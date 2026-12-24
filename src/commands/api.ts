import { AxiError } from "axi-sdk-js";
import { readFile } from "node:fs/promises";
import { assertKnownFlags, flagBool, flagList, flagNumber, flagString, parseArgs } from "../lib/args.js";
import { buildUrl, request, type AdoHost } from "../lib/client.js";
import { ADO_HOSTS, normalizeOrg, parseAdoApiUrl } from "../lib/adoUrl.js";
import { resolveProfile } from "../lib/config.js";
import { profileFromArgs } from "../lib/context.js";
import { pickFields, truncate } from "../lib/format.js";
import { readStdinIfPiped } from "../lib/stdin.js";
import { assertPlainRoute, assertSecretResultAllowed, hideRawJson } from "../lib/secrets.js";
import { assertRawWriteAllowed, hosted, isRawWriteMethod } from "../lib/writes.js";

const API_FLAGS = [
  "config",
  "method",
  "body",
  "query",
  "api-version",
  "host",
  "no-project",
  "raw",
  "limit",
  "content-type",
  "input",
  "paginate",
];
const HOSTS = Object.keys(ADO_HOSTS);
const CONTENT_TYPES: Record<string, string> = {
  json: "application/json",
  "json-patch": "application/json-patch+json",
  "merge-patch": "application/merge-patch+json",
  text: "text/plain",
};

function assertUrlMatch(flag: string, value: string | undefined, expected: string | undefined): void {
  if (value !== undefined && value.toLowerCase() !== expected?.toLowerCase()) {
    throw new AxiError(`--${flag} conflicts with the API URL`, "VALIDATION_ERROR", [
      `Remove --${flag} or use a URL with matching context; URL context is never silently overridden`,
    ]);
  }
}

function invalidJsonPosition(text: string): number {
  let i = 0;
  const next = (pattern: RegExp): boolean => {
    if (!pattern.test(text.charAt(i))) return false;
    i++;
    return true;
  };
  const skip = (): void => { while (next(/[ \t\n\r]/)); };
  const eat = (char: string): boolean => {
    skip();
    return text[i] === char && next(/./s);
  };
  const word = (expected: string): boolean => [...expected].every((char) => text[i] === char && next(/./s));
  const digits = (): boolean => {
    if (!next(/\d/)) return false;
    while (next(/\d/));
    return true;
  };
  const number = (): boolean => {
    next(/-/);
    if (!next(/0/) && !digits()) return false;
    if (next(/\./) && !digits()) return false;
    if (next(/[eE]/)) {
      next(/[+-]/);
      return digits();
    }
    return true;
  };
  const string = (): boolean => {
    i++;
    for (;;) {
      if (next(/"/)) return true;
      if (next(/\\/)) {
        if (next(/u/)) {
          if (![0, 1, 2, 3].every(() => next(/[0-9a-fA-F]/))) return false;
        } else if (!next(/["\\/bfnrt]/)) return false;
      } else if (!next(/[^\x00-\x1f]/)) return false;
    }
  };
  const scalar = (): boolean => {
    const char = text[i];
    if (char === '"') return string();
    if (char === "t") return word("true");
    if (char === "f") return word("false");
    if (char === "n") return word("null");
    return number();
  };
  const closes: string[] = [];
  for (;;) {
    skip();
    if (closes.at(-1) === "}") {
      if (text[i] !== '"' || !string() || !eat(":")) return i;
      skip();
    }
    const char = text[i];
    if (char === "{" || char === "[") {
      i++;
      const close = char === "{" ? "}" : "]";
      if (!eat(close)) {
        closes.push(close);
        continue;
      }
    } else if (!scalar()) {
      return i;
    }
    while (closes.length) {
      if (eat(",")) break;
      if (!eat(closes.at(-1)!)) return i;
      closes.pop();
    }
    if (!closes.length) {
      skip();
      return i;
    }
  }
}

function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const position = invalidJsonPosition(text);
    const lines = text.slice(0, position).split(/\r\n|\r|\n/);
    const codePoint = text.codePointAt(position);
    const found = codePoint === undefined ? "end of input" : `'${String.fromCodePoint(codePoint)}'`;
    throw new AxiError(
      `--body is not valid JSON at position ${position} (line ${lines.length} column ${lines.at(-1)!.length + 1}): unexpected ${found}`,
      "VALIDATION_ERROR",
      [
        "Wrap the whole body in single quotes so the shell keeps its double quotes",
        `Example: --body '{"query":"SELECT [System.Id] FROM WorkItems"}'`,
      ],
    );
  }
}

function selectFields(payload: unknown, fields: string[] | undefined, paginate = false): unknown {
  if (!fields?.length) return payload;
  const pick = (item: unknown): unknown => item !== null && typeof item === "object" && !Array.isArray(item)
    ? pickFields([item as Record<string, unknown>], fields)[0] : item;
  if (Array.isArray(payload)) return payload.map(pick);
  const value = (payload as { value?: unknown } | null)?.value;
  if (Array.isArray(value)) return { ...(payload as object), value: value.map(pick) };
  const projected = pick(payload);
  if (paginate && payload !== null && typeof payload === "object" && Object.hasOwn(payload, "continuationToken")) {
    return { ...(projected as object), continuationToken: (payload as { continuationToken: unknown }).continuationToken };
  }
  return projected;
}

export async function apiCommand(argv: string[]): Promise<Record<string, unknown>> {
  const args = parseArgs(argv);
  assertKnownFlags(args, API_FLAGS, "api");

  let method = flagString(args, "method")?.toUpperCase();
  let path = args.positionals[0];
  if (path && /^(GET|HEAD|POST|PATCH|PUT|DELETE)$/i.test(path)) {
    method = path.toUpperCase();
    path = args.positionals[1];
  }
  if (!path) {
    throw new AxiError("an API path is required", "VALIDATION_ERROR", [
      "Usage: ado-axi api [GET|HEAD|POST|PATCH|PUT|DELETE] <path|url> [--body '<json>' | --input <file>] [--query 'k=v&k2=v2']",
      "Example: ado-axi api _apis/wiki/wikis",
      "Example: ado-axi api POST _apis/wit/wiql --body '{\"query\":\"SELECT [System.Id] FROM WorkItems\"}'",
      "Use a relative path (--no-project for org-level paths) or a full HTTPS Azure DevOps REST URL",
      `Work item writes need JSON-Patch: --content-type json-patch --body '[{"op":"add","path":"/fields/System.State","value":"Active"}]'`,
    ]);
  }

  const apiUrl = parseAdoApiUrl(path);
  const host = (flagString(args, "host") ?? apiUrl?.host ?? "dev") as AdoHost;
  if (!HOSTS.includes(host)) {
    throw new AxiError(`unknown --host '${host}'`, "VALIDATION_ERROR", [
      `Valid hosts: ${HOSTS.join(", ")}`,
    ]);
  }

  if (apiUrl) {
    const org = flagString(args, "org");
    assertUrlMatch("org", org === undefined ? undefined : normalizeOrg(org), apiUrl.org);
    assertUrlMatch("project", flagString(args, "project"), apiUrl.project);
    assertUrlMatch("host", flagString(args, "host"), apiUrl.host);
    if (flagBool(args, "no-project") && apiUrl.project !== undefined) {
      throw new AxiError("--no-project conflicts with the project in the API URL", "VALIDATION_ERROR", [
        "Remove --no-project or use an organization-level API URL",
      ]);
    }
    path = apiUrl.path;
  }

  const rawBody = flagString(args, "body");
  const input = flagString(args, "input");
  if (method === undefined && (rawBody !== undefined || input !== undefined)) method = "POST";
  if (method !== undefined) assertRawWriteAllowed(isRawWriteMethod(method));

  let body: unknown;
  if (rawBody !== undefined) {
    if (input !== undefined) {
      throw new AxiError("--input and --body cannot be combined", "VALIDATION_ERROR");
    }
    body = parseJsonBody(rawBody);
  }

  const raw = flagBool(args, "raw");
  const fields = flagList(args, "fields");
  if (fields !== undefined && (method === "HEAD" || raw)) {
    throw new AxiError("--fields requires a JSON response", "VALIDATION_ERROR", [
      "Remove --fields, or drop --raw and use a method other than HEAD",
    ]);
  }

  const profile = apiUrl
    ? resolveProfile({
        config: flagString(args, "config"),
        profile: flagString(args, "profile"),
        org: flagString(args, "profile") ? undefined : apiUrl.org,
        project: apiUrl.project,
      })
    : profileFromArgs(args);
  if (apiUrl) {
    assertUrlMatch("profile", profile.org, apiUrl.org);
    profile.project = apiUrl.project;
  }

  const query: Record<string, string> = Object.assign(Object.create(null), apiUrl?.query);
  const setQuery = (key: string, value: string, flag: string): void => {
    if (apiUrl && Object.hasOwn(apiUrl.query, key) && apiUrl.query[key] !== value) {
      throw new AxiError(`--${flag} conflicts with '${key}' in the API URL`, "VALIDATION_ERROR", [
        `Remove --${flag} or update the URL query to match`,
      ]);
    }
    query[key] = value;
  };
  const rawQuery = flagString(args, "query");
  if (rawQuery) {
    for (const [key, value] of new URLSearchParams(rawQuery)) setQuery(key, value, "query");
  }
  const limit = flagNumber(args, "limit");
  if (limit !== undefined) setQuery("$top", String(limit), "limit");
  const apiVersion = flagString(args, "api-version");
  if (apiUrl && apiVersion !== undefined) setQuery("api-version", apiVersion, "api-version");

  if (rawBody === undefined) {
    if (input !== undefined) {
      try {
        body = await readFile(input);
      } catch {
        throw new AxiError("cannot read --input file", "VALIDATION_ERROR");
      }
    } else {
      body = await readStdinIfPiped();
    }
  }

  if (method === undefined) {
    assertRawWriteAllowed(body !== undefined);
    method = body === undefined ? "GET" : "POST";
  }

  let contentType: string | undefined;
  const rawContentType = flagString(args, "content-type");
  if (rawContentType) {
    contentType = CONTENT_TYPES[rawContentType] ?? rawContentType;
    if (!contentType.includes("/")) {
      throw new AxiError(`unknown --content-type '${rawContentType}'`, "VALIDATION_ERROR", [
        `Shorthands: ${Object.keys(CONTENT_TYPES).join(", ")} — or pass a full media type`,
      ]);
    }
  }

  const options = {
    method,
    path,
    project: flagBool(args, "no-project") ? undefined : profile.project,
    query,
    body,
    apiVersion,
    contentType,
    host,
    raw,
  };

  // A hosted run sends the path as release 1.x did.
  if (!hosted()) assertPlainRoute(path);
  assertSecretResultAllowed(profile, method, path);

  const paginate = flagBool(args, "paginate");
  if (paginate && (options.method !== "GET" || options.raw || body !== undefined)) {
    throw new AxiError("--paginate requires GET with a JSON response and no body", "VALIDATION_ERROR");
  }
  const url = buildUrl(profile, options);
  let token: string | null = null;
  const pages: unknown[] = [];
  const seen = new Set<string>();
  let result: unknown;
  do {
    let responseHeaders = new Headers();
    result = await request<unknown>(profile, {
      ...options,
      classifyUnknownPath: true,
      onHeaders: (headers) => { responseHeaders = headers; },
    });
    if (options.method === "HEAD") {
      return { request: { method: options.method, url }, headers: Object.fromEntries(responseHeaders) };
    }
    if (!paginate) break;
    const bodyToken = result && typeof result === "object" && "continuationToken" in result
      ? (result as { continuationToken: unknown }).continuationToken : undefined;
    pages.push(selectFields(result, fields, paginate));
    token = responseHeaders.get("x-ms-continuationtoken") || (typeof bodyToken === "string" ? bodyToken : null);
    if (token) {
      if (seen.has(token)) throw new AxiError("pagination returned a repeated continuation token", "API_ERROR");
      seen.add(token);
      query.continuationToken = token;
    }
  } while (token);

  if (paginate) return { request: { method: options.method, url }, pages };

  if (typeof result === "string") {
    const text = truncate(hideRawJson(result), flagBool(args, "full") ? Number.MAX_SAFE_INTEGER : 4000);
    return { request: { method: options.method, url }, response: text.text };
  }

  const payload = selectFields(result, fields) as Record<string, unknown> | null;
  const out: Record<string, unknown> = { request: { method: options.method, url } };
  if (payload && typeof payload === "object" && Array.isArray((payload as { value?: unknown[] }).value)) {
    const value = (payload as { value: unknown[]; count?: number }).value;
    out.count = (payload as { count?: number }).count ?? value.length;
    out.value = value;
  } else {
    out.response = payload ?? "(empty response, the request succeeded)";
  }
  return out;
}
