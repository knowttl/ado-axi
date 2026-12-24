import { AxiError } from "axi-sdk-js";
import { resolveCredential } from "./auth.js";
import { cut, hideSecretText, redactOwnText } from "./secrets.js";
import type { ResolvedProfile } from "./config.js";
import { ADO_HOSTS, assertRelativeApiPath, normalizeOrg, type AdoHost } from "./adoUrl.js";

export const DEFAULT_API_VERSION = "7.1";
const CREDENTIAL_CHECK_PATH = "_apis/connectionData";
const SIGN_IN_PATH = /^\/(?:[^/]+\/)?_signin\/?$/i;
const API_PATH_HINT = "Azure DevOps REST API paths start with _apis/, for example `ado-axi api _apis/pipelines`";

export type { AdoHost } from "./adoUrl.js";

export interface RequestOptions {
  method?: string;
  /** Path after the org (and project) segment, e.g. `_apis/wit/workitems/42`. */
  path: string;
  classifyUnknownPath?: boolean;
  project?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  apiVersion?: string;
  contentType?: string;
  /** Apply a server-provided entity tag as the HTTP mutation precondition. */
  ifMatch?: string;
  host?: AdoHost;
  /** Override the Accept header — build logs and file content need `text/plain`. */
  accept?: string;
  /** Return the raw response text instead of parsed JSON (logs, files). */
  raw?: boolean;
  /** Read binary content with a hard bound, including responses without Content-Length. */
  binaryMaxBytes?: number;
  signal?: AbortSignal;
  /** Observe pagination headers without exposing response bodies to callers. */
  onHeaders?: (headers: Headers) => void;
}

export function buildUrl(profile: ResolvedProfile, options: RequestOptions): string {
  assertRelativeApiPath(options.path);
  const host = ADO_HOSTS[options.host ?? "dev"];
  const segments = [encodeURIComponent(normalizeOrg(profile.org))];
  const project = options.project;
  if (project) segments.push(encodeURIComponent(project));
  const path = options.path.replace(/^\/+/, "");
  const url = new URL(`https://${host}/${segments.join("/")}/${path}`);
  const query = options.query ?? {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
  if (!url.searchParams.has("api-version")) {
    url.searchParams.set("api-version", options.apiVersion ?? DEFAULT_API_VERSION);
  }
  return url.toString();
}

export async function request<T = unknown>(
  profile: ResolvedProfile,
  options: RequestOptions,
): Promise<T> {
  const url = buildUrl(profile, options);
  options.signal?.throwIfAborted();
  const credential = await (options.signal
    ? resolveCredential(profile, options.signal)
    : resolveCredential(profile));
  return requestWithCredential<T>(profile, options, url, credential.header);
}

async function requestWithCredential<T>(
  profile: ResolvedProfile,
  options: RequestOptions,
  url: string,
  authorization: string,
): Promise<T> {
  options.signal?.throwIfAborted();
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    Authorization: authorization,
    Accept: options.accept ?? "application/json",
    "User-Agent": "ado-axi",
  };
  if (options.ifMatch !== undefined) headers["If-Match"] = options.ifMatch;
  let body: string | Uint8Array | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = options.contentType ?? "application/json";
    body =
      typeof options.body === "string" || options.body instanceof Uint8Array
        ? options.body
        : JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(url, { method, headers, body, signal: options.signal });
  } catch (err) {
    options.signal?.throwIfAborted();
    throw new AxiError(
      `network error contacting Azure DevOps (${profile.org})`,
      "NETWORK_ERROR",
      [
        `Check connectivity to https://${ADO_HOSTS[options.host ?? "dev"]}`,
        (err as Error).message,
        "Run `ado-axi doctor` to verify the profile",
      ],
    );
  }

  if (!response.ok) {
    if (options.binaryMaxBytes !== undefined) {
      await response.body?.cancel();
      throw new AxiError(`attachment download failed (HTTP ${response.status})`, "API_ERROR");
    }
    const text = await response.text();
    options.signal?.throwIfAborted();
    throw translateError(response, text, profile, url, options.path);
  }
  if (isSignInRedirect(response)) {
    await response.body?.cancel();
    throw await signInPageError(profile, options, url, authorization, response);
  }

  let binary: Buffer | undefined;
  if (options.binaryMaxBytes !== undefined) {
    const max = options.binaryMaxBytes;
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    try {
      if (Number(response.headers.get("content-length")) > max) {
        throw new AxiError(`attachment exceeds the ${max} byte limit`, "SIZE_LIMIT");
      }
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > max) throw new AxiError(`attachment exceeds the ${max} byte limit`, "SIZE_LIMIT");
          chunks.push(value);
        }
      }
    } finally {
      await reader?.cancel();
    }
    binary = Buffer.concat(chunks, size);
  }
  const isHtml = /^text\/html\s*(?:;|$)/i.test(response.headers.get("content-type") ?? "");
  const text = binary === undefined ? await response.text() : isHtml ? binary.toString("utf8") : "";
  options.signal?.throwIfAborted();
  if (isHtml && isSignInDocument(text)) {
    throw await signInPageError(profile, options, url, authorization, response);
  }
  options.onHeaders?.(response.headers);
  if (binary !== undefined) return binary as unknown as T;
  if (options.raw) return text as unknown as T;
  if (!text) return undefined as unknown as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AxiError(
      `invalid JSON response from Azure DevOps (HTTP ${response.status}; content-type: ${response.headers.get("content-type") ?? "unknown"})`,
      "RESPONSE_INVALID",
      ["Check whether a proxy or gateway is returning a non-JSON response"],
    );
  }
}

function isSignInRedirect(response: Response): boolean {
  if (!response.redirected) return false;
  const { protocol, hostname, pathname } = new URL(response.url);
  return protocol === "https:"
    && (hostname === ADO_HOSTS.dev || hostname.endsWith(".dev.azure.com") || hostname.endsWith(".visualstudio.com"))
    && SIGN_IN_PATH.test(pathname);
}

function signInHost(response: Response): string | undefined {
  if (!response.redirected) return undefined;
  const landing = new URL(response.url);
  if (!SIGN_IN_PATH.test(landing.pathname)) return landing.host;
  const replyTo = landing.searchParams.get("reply_to");
  return replyTo && URL.canParse(replyTo) ? new URL(replyTo).host : undefined;
}

function isSignInDocument(text: string): boolean {
  return /^\s*(?:<!doctype\s+html\b[^>]*>\s*)?(?:<html\b[^>]*>\s*)?(?:<head\b[^>]*>\s*(?:<(?:meta|link|base)\b[^>]*>\s*)*)?<title\b[^>]*>\s*Azure DevOps Services \| Sign In\s*<\/title\s*>/i.test(text);
}

async function signInPageError(
  profile: ResolvedProfile,
  options: RequestOptions,
  url: string,
  authorization: string,
  response: Response,
): Promise<AxiError> {
  options.signal?.throwIfAborted();
  const probe = { path: CREDENTIAL_CHECK_PATH, apiVersion: "7.1-preview", signal: options.signal };
  const probeUrl = buildUrl(profile, probe);
  const endpoint = new URL(url);
  const probeEndpoint = new URL(probeUrl);
  if (endpoint.origin === probeEndpoint.origin
    && decodeURIComponent(endpoint.pathname).replace(/\/$/, "").toLowerCase() === probeEndpoint.pathname.toLowerCase()) {
    return authRequired(profile);
  }
  let data: { authenticatedUser?: { descriptor?: string } } | undefined;
  try {
    data = await requestWithCredential(profile, probe, probeUrl, authorization);
  } catch {
    options.signal?.throwIfAborted();
    return authRequired(profile);
  }
  if (!options.classifyUnknownPath) return authRequired(profile);
  const descriptor = data?.authenticatedUser?.descriptor;
  if (typeof descriptor !== "string" || !descriptor.trim() || /^System:PublicAccess(?:;|$)/i.test(descriptor.trim())) {
    return authRequired(profile);
  }
  const host = signInHost(response);
  if (host && host !== endpoint.host) {
    return new AxiError(`sign-in required by ${host} after a redirect`, "AUTH_REQUIRED", [
      `Azure DevOps redirected ${endpoint.pathname} to ${host}, which answered with a sign-in page`,
      `The credential works for org '${profile.org}' but is not forwarded to another host on a redirect, so ado-axi cannot authenticate this download`,
    ]);
  }
  return new AxiError(`not found: ${endpoint.pathname}`, "NOT_FOUND", [
    `Azure DevOps answered with a sign-in page although the credential works for org '${profile.org}', so this path is not a REST API route`,
    API_PATH_HINT,
  ]);
}

function authRequired(profile: ResolvedProfile): AxiError {
  return new AxiError(`not authorized for org '${profile.org}'`, "AUTH_REQUIRED", [
    profile.auth === "pat"
      ? `The PAT in $${profile.patEnv ?? "ADO_AXI_PAT"} is missing, expired, or lacks scope`
      : "Run `az login` - the Azure CLI token was rejected or expired",
    "Run `ado-axi doctor` to verify authentication for this profile",
  ]);
}

function translateError(
  response: Response,
  text: string,
  profile: ResolvedProfile,
  url: string,
  requestPath: string,
): AxiError {
  if (response.status === 401) return authRequired(profile);
  let message = cut(hideSecretText(redactOwnText(text)), 400);
  let typeKey: string | undefined;
  let hasApiMessage = false;
  try {
    const parsed = JSON.parse(text) as { message?: string; typeKey?: string };
    if (parsed.message) {
      message = hideSecretText(parsed.message);
      hasApiMessage = true;
    }
    typeKey = parsed.typeKey;
  } catch {
    /* HTML sign-in pages and empty bodies fall through */
  }

  const path = new URL(url).pathname;

  if (response.status === 403) {
    return new AxiError(`access denied: ${message}`, "FORBIDDEN", [
      "The identity is authenticated but lacks permission for this resource",
      profile.auth === "pat" ? "Check the PAT scopes" : "Check the account's Azure DevOps permissions",
    ]);
  }
  if (response.status === 404) {
    if (!hasApiMessage || !/^\/*_apis\//i.test(requestPath)) {
      return new AxiError(`not found: ${path}`, "NOT_FOUND", [message, API_PATH_HINT]);
    }
    const wrongProject = /TF200016|does not exist/i.test(message);
    return new AxiError(`not found: ${path}`, "NOT_FOUND", [
      message,
      wrongProject
        ? `Project '${profile.project ?? ""}' was not found in org '${profile.org}' — pass --org <org> or use a profile that points at the right org`
        : "Check the org, project, id, and repository name",
      wrongProject
        ? "Run `ado-axi config list` to see configured orgs and profiles"
        : "Run `ado-axi project list` to see available projects",
    ]);
  }
  if (response.status === 400) {
    return new AxiError(message || "bad request", "VALIDATION_ERROR", [
      typeKey ? `type: ${typeKey}` : "Check the flag values passed to this command",
    ]);
  }
  if (response.status === 409) {
    return new AxiError(message || "conflict", "CONFLICT", [
      "The resource changed concurrently or the requested transition conflicts with its current state",
      "Re-read the resource before retrying",
    ]);
  }
  if (response.status === 412) {
    return new AxiError(message || "precondition failed", "PRECONDITION_FAILED", [
      /VS403351|Test Operation/i.test(message)
        ? "The resource changed since the revision you tested against — re-read it and retry"
        : "A precondition (If-Match / test operation) on this request failed",
    ]);
  }
  if (response.status === 429) {
    return new AxiError("rate limited by Azure DevOps", "RATE_LIMITED", [
      `Retry after ${response.headers.get("retry-after") ?? "a few"} seconds`,
      "Narrow the query with --limit or more filters",
    ]);
  }
  return new AxiError(message || `HTTP ${response.status}`, "API_ERROR", [
    `HTTP ${response.status} from ${path}`,
  ]);
}

export interface ListResponse<T> {
  count?: number;
  value?: T[];
}

export async function requestList<T>(
  profile: ResolvedProfile,
  options: RequestOptions,
): Promise<T[]> {
  const result = await request<ListResponse<T>>(profile, options);
  return result?.value ?? [];
}
