import { randomUUID } from "node:crypto";
import { AxiError } from "axi-sdk-js";
import { hosted } from "./writes.js";

export const REDACTED = "***";
/** Masked values carry this symbol until the output sink prints them, so projections and truncation never confuse it with text. */
export const HIDDEN: unique symbol = Symbol("hidden");
/** A hidden value inside text, printed as REDACTED by the output sink. No vendor text can imitate it. */
export const HIDDEN_TEXT = `\uE000${randomUUID()}\uE001`;
export const SECRETS_HIDDEN = "Azure DevOps returned secret values that are shown as ***. Set \"showSecrets\": true on the file profile, or ADO_AXI_SHOW_SECRETS=1 when no file profile is selected, to show them";

/** hide and show follow an explicit or default setting, and legacy keeps a hosted run without a setting exactly as before. */
export type SecretMode = "hide" | "show" | "legacy";

const MIN_ENCODED_SECRET = 8;
// Field names that hold a secret, compared without case, dashes, dots or underscores.
// A bare "token" is left out because ACL tokens are security namespace paths, not secrets.
const SECRET_NAME = /password|passwd|passphrase|secret|privatekey|signingkey|(?:access|refresh|session|api|pat|oidc|alternate|id|bearer|sas|auth|github|npm|csrf)token(?:value)?$|basicauth(?:header)?$|accountkey|apikey|subscriptionkey|connectionstring|serviceprincipalkey|credential|certificate|authorization|cookie|^sig$/;
// Names that describe a secret but hold none, such as credentialType, authorizationId or passwordPolicy.
const DESCRIBES_SECRET = /(?:id|ids|type|types|name|names|kind|scheme|schemes|version|count|enabled|required|mode|state|status|url|uri|ref|reference|expiration|expires|expireson|date|time|length|format|source|thumbprint|digest|hash|fingerprint|policy|policies|scope|scopes)$/;
// A first word such as isSecret or useCredentials, but not userPassword or issuerCertificate.
const DESCRIBING_WORD = new Set(["is", "has", "use", "uses", "require", "requires", "allow", "enable"]);

/** One matcher for raw and audit output: true when a field of this name holds a secret value. */
export function isSecretField(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const first = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).find(Boolean);
  return SECRET_NAME.test(normalized) && !DESCRIBES_SECRET.test(normalized) && !DESCRIBING_WORD.has(first ?? "");
}

/** A value that is exactly the placeholder or an existing mark hides nothing, so it stays as it is and adds no notice. */
export const placeholder = (value: unknown): boolean => value === REDACTED || value === HIDDEN_TEXT;

/** An absent or empty value holds no secret, so it is printed as it is and adds no notice. */
export const empty = (value: unknown): boolean => value === undefined || value === null || value === ""
  || (typeof value === "object" && !(value instanceof Uint8Array) && Object.keys(value).length === 0);

// Routes whose successful write answers with a new token value, matched after normalizeRoute.
const SECRET_RESULT_ROUTE = /(?:^|\/)_apis\/(?:tokens?(?:\/|$)|delegatedauthorization\/sessiontokens(?:\/|$)|distributedtask\/hubs\/[^/]+\/plans\/[^/]+\/jobs\/[^/]+\/oidctoken(?:\/|$))/;

// A form of the own credential. Only the hex digits of its own percent escapes match in any case,
// every other character exactly, and the text is never rewritten to match.
type Form = { text: string; anyCase: ReadonlySet<number> };
const own = new Map<string, Form>();
const PREFIX = 4;
let index: { short: Form[]; lengths: Map<string, number[]>; forms: Map<string, Form[]>; shortest: number } | undefined;
let mode: SecretMode | undefined;
let hidden = false;

function addForm(text: string, encoded = false): void {
  const anyCase = new Set<number>();
  if (encoded) {
    for (const { index: at } of text.matchAll(/%[0-9A-F]{2}/g)) {
      for (const digit of [at + 1, at + 2]) if (/[A-F]/.test(text[digit]!)) anyCase.add(digit);
    }
  }
  const known = own.get(text);
  if (!known || known.anyCase.size < anyCase.size) own.set(text, { text, anyCase });
}

/** Register the tool's own credential so it never reaches output, including its encoded forms. */
export function registerOwnSecret(secret: string | undefined): void {
  if (!secret) return;
  addForm(secret);
  addForm(JSON.stringify(secret).slice(1, -1));
  try {
    addForm(encodeURIComponent(secret), true);
  } catch {
    /* lone surrogates have no URI form */
  }
  if (secret.length >= MIN_ENCODED_SECRET) {
    const bytes = Buffer.from(secret);
    // The exact forms also cover the last character, which the cores below leave out.
    const exact = bytes.toString("base64").replace(/=+$/, "");
    addForm(exact);
    addForm(exact.replaceAll("+", "-").replaceAll("/", "_"));
    // Each of the three byte alignments leaves a stable core inside longer base64 text.
    for (const offset of [0, 1, 2]) {
      const core = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64")
        .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
      addForm(core);
      addForm(core.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  index = undefined;
}

// Folds the case of escape digits in a slice. It only picks candidates, and formAt decides.
const fold = (slice: string): string =>
  slice.includes("%") ? slice.replace(/%[0-9a-f]{1,2}/gi, (escape) => escape.toUpperCase()) : slice;

function formAt(text: string, at: number, form: Form): boolean {
  if (at < 0 || at + form.text.length > text.length) return false;
  for (let offset = 0; offset < form.text.length; offset++) {
    const found = text[at + offset]!;
    const wanted = form.text[offset]!;
    if (found !== wanted && !(form.anyCase.has(offset) && found.toUpperCase() === wanted)) return false;
  }
  return true;
}

/**
 * One scan over the text. Each position is looked up by its first characters, which give the
 * distinct secret lengths to try, so many secrets that share a prefix stay fast.
 */
export function redactOwnText(value: string): string {
  if (!index) {
    const sorted = [...own.values()].sort((a, b) => b.text.length - a.text.length);
    const lengths = new Map<string, number[]>();
    const forms = new Map<string, Form[]>();
    for (const form of sorted.filter((item) => item.text.length >= PREFIX)) {
      const key = fold(form.text.slice(0, PREFIX));
      const known = lengths.get(key) ?? [];
      if (!known.includes(form.text.length)) lengths.set(key, [...known, form.text.length]);
      const folded = fold(form.text);
      forms.set(folded, [...forms.get(folded) ?? [], form]);
    }
    index = { short: sorted.filter((item) => item.text.length < PREFIX), lengths, forms,
      shortest: Math.min(...sorted.map((item) => item.text.length)) };
  }
  if (value.length < index.shortest) return value;
  const { lengths, forms, short } = index;
  // Every position is looked at, so a secret that starts inside another one still counts.
  // Matches that overlap print one REDACTED, and matches that only touch keep one each.
  let out = "";
  let cursor = 0;
  let start = -1;
  let end = -1;
  for (let at = 0; at < value.length; at++) {
    let hit = at + PREFIX <= value.length
      ? lengths.get(fold(value.slice(at, at + PREFIX)))?.find((length) =>
        forms.get(fold(value.slice(at, at + length)))?.some((form) => formAt(value, at, form)))
      : undefined;
    hit ??= short.find((form) => formAt(value, at, form))?.text.length;
    if (hit === undefined) continue;
    if (at < end) {
      end = Math.max(end, at + hit);
      continue;
    }
    if (end !== -1) {
      out += `${value.slice(cursor, start)}${REDACTED}`;
      cursor = end;
    }
    start = at;
    end = at + hit;
  }
  return end === -1 ? value : `${out}${value.slice(cursor, start)}${REDACTED}${value.slice(end)}`;
}

/** The length of a text as it will be printed. */
export const printedLength = (text: string): number => text.split(HIDDEN_TEXT).join(REDACTED).length;

/** Cuts at most `limit` printed characters without splitting a hidden marker or REDACTED. */
export function cut(text: string, limit: number): string {
  let printed = 0;
  let end = 0;
  for (const [position, part] of text.split(HIDDEN_TEXT).entries()) {
    if (position > 0) {
      if (printed + REDACTED.length > limit) return text.slice(0, end);
      printed += REDACTED.length;
      end += HIDDEN_TEXT.length;
    }
    if (part.length > limit - printed) {
      let stop = limit - printed;
      const start = part.lastIndexOf(REDACTED, stop - 1);
      if (start !== -1 && start + REDACTED.length > stop) stop = start;
      return text.slice(0, end + stop);
    }
    printed += part.length;
    end += part.length;
  }
  return text;
}

const BASE64URL = /[A-Za-z0-9_-]/;
const WORD = /[A-Za-z0-9_]/;

/** JWTs in one pass: a failed candidate skips every later start inside the same run. */
function hideJwts(text: string): string {
  const start = /eyJ/g;
  const run = (from: number): number => {
    let end = from;
    while (end < text.length && BASE64URL.test(text[end]!)) end++;
    return end;
  };
  let out = "";
  let last = 0;
  for (let match = start.exec(text); match !== null; match = start.exec(text)) {
    const at = match.index;
    if (at > 0 && WORD.test(text[at - 1]!)) continue;
    const first = run(at);
    if (text[first] !== "." || first - at < 7) {
      start.lastIndex = Math.max(first, at + 1);
      continue;
    }
    const second = run(first + 1);
    if (text[second] !== "." || second - first - 1 < 4) {
      start.lastIndex = Math.max(second, at + 1);
      continue;
    }
    const third = run(second + 1);
    if (third === second + 1) {
      start.lastIndex = third + 1;
      continue;
    }
    out += text.slice(last, at) + HIDDEN_TEXT;
    last = start.lastIndex = third;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Private-key blocks in one pass: a BEGIN without an END hides the rest of the text. */
function hidePrivateKeys(text: string): string {
  if (!text.includes("-----BEGIN ")) return text;
  const begin = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g;
  const close = /-----END (?:[A-Z]+ )*PRIVATE KEY-----/g;
  let out = "";
  let last = 0;
  for (let match = begin.exec(text); match !== null; match = begin.exec(text)) {
    close.lastIndex = match.index + match[0].length;
    const end = close.exec(text);
    out += text.slice(last, match.index) + HIDDEN_TEXT;
    if (!end) return out;
    last = begin.lastIndex = end.index + end[0].length;
  }
  return last === 0 ? text : out + text.slice(last);
}

const BLANK = String.raw`[^\S\r\n]`;
const AUTHORIZATION = String.raw`\b((?:proxy-)?authorization["']?${BLANK}*[:=]${BLANK}*)`;
const PARAMETER_SCHEMES = "digest|oauth|hawk|mac|signature|aws4-hmac-sha256|sharedkey|sharedkeylite|sharedaccesssignature";
const SCHEME = String.raw`((?:bearer|basic|negotiate|ntlm|token|${PARAMETER_SCHEMES})${BLANK}+)?`;
// A quoted header value ends at its own quote. The scheme stands inside or before the quote.
const QUOTED_AUTHORIZATION = new RegExp(String.raw`${AUTHORIZATION}${SCHEME}(["'])${SCHEME}((?:\\.|(?!\3)[^\\\r\n])*)`, "gi");
// These schemes carry several parameters, so the rest of the line belongs to the value.
const PARAMETER_AUTHORIZATION = new RegExp(String.raw`${AUTHORIZATION}((?:${PARAMETER_SCHEMES})${BLANK}+)([^\r\n]+)`, "gi");
// ${{ name }} may hold blanks anywhere in the value, so it counts as one character of it.
const AUTHORIZATION_HEADER = new RegExp(String.raw`${AUTHORIZATION}${SCHEME}((?:\$\{\{[^{}\r\n]{0,120}\}\}|[^\s,;"'<>])+)`, "gi");
// User information ends at the last @ before the host, so a password may contain @.
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#"'<>]{1,512}@/gi;
const SIGNATURE = /([?&;]sig=)[^&\s"'<>#()]+/gi;
const QUOTED_FIELD = /"([^"\\\n]{1,80})"([ \t]{0,8}:[ \t]{0,8})"((?:[^"\\\n]|\\.)*)("|$)/gm;
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,80})([ \t]{0,8}=[ \t]{0,8})("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"'&;,<>]+)/g;
// password: value in YAML, only at the start of a line.
const YAML_FIELD = /^([ \t]*(?:-[ \t]+)?)([A-Za-z0-9_.-]{1,80})(:[ \t]+)(\S[^\r\n]*)/gm;
const unquoted = (value: string): string => (/^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value);
// $(name) and ${{ parameters.name }} name a pipeline variable and do not hold its value.
const VARIABLE_REFERENCE = /^(?:\$\([\w.-]{1,100}\)|\$\{\{ {0,8}[\w.-]{1,100} {0,8}\}\})$/;
/** Text under a secret name that holds nothing to hide. */
const harmless = (value: string): boolean => {
  const text = unquoted(value.trim());
  return placeholder(text) || text === "" || /^(?:null|~)$/i.test(text) || VARIABLE_REFERENCE.test(text);
};

/** Secrets that a vendor string can hold in any field: links, headers, keys and tokens. */
export function hideStringSecrets(text: string): string {
  if (secretMode() !== "hide") return text;
  return hideJwts(hidePrivateKeys(text))
    .replace(QUOTED_AUTHORIZATION, (match, head: string, outer = "", quote: string, scheme = "", value: string) =>
      (harmless(value) ? match : `${head}${outer}${quote}${scheme}${HIDDEN_TEXT}`))
    .replace(PARAMETER_AUTHORIZATION, (match, head: string, scheme: string, value: string) =>
      (harmless(value) ? match : `${head}${scheme}${HIDDEN_TEXT}`))
    .replace(AUTHORIZATION_HEADER, (match, head: string, scheme = "", value: string) =>
      (harmless(value) ? match : `${head}${scheme}${HIDDEN_TEXT}`))
    .replace(URL_USERINFO, (match, scheme: string) => (placeholder(match.slice(scheme.length, -1)) ? match : `${scheme}${HIDDEN_TEXT}@`))
    .replace(SIGNATURE, (match, head: string) => (placeholder(match.slice(head.length)) ? match : `${head}${HIDDEN_TEXT}`));
}

/** Text that is not JSON, such as logs and error bodies, also hides "name": "value" and name=value secrets. */
export function hideSecretText(text: string): string {
  if (secretMode() !== "hide") return text;
  return hideStringSecrets(text)
    .replace(QUOTED_FIELD, (match, name: string, colon: string, value: string, close: string) =>
      (isSecretField(name) && !harmless(value) ? `"${name}"${colon}"${HIDDEN_TEXT}${close}` : match))
    .replace(ASSIGNMENT, (match, name: string, separator: string, value: string) =>
      (isSecretField(name) && !/authorization/i.test(name) && !harmless(value) ? `${name}${separator}${HIDDEN_TEXT}` : match))
    .replace(YAML_FIELD, (match, indent: string, name: string, colon: string, value: string) =>
      (isSecretField(name) && !/authorization/i.test(name) && !harmless(value) ? `${indent}${name}${colon}${HIDDEN_TEXT}` : match));
}

function setting(value: unknown, name: string): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  if (/^(|0|false)$/i.test(String(value))) return false;
  if (/^(1|true)$/i.test(String(value))) return true;
  throw new AxiError(`${name} must be 1, true, 0 or false`, "CONFIG_INVALID", [`Unset ${name} or set it to 1, true, 0 or false`]);
}

/** A file profile decides with its showSecrets field, and a profile without a file uses ADO_AXI_SHOW_SECRETS. */
export function profileSecretMode(profile: { configPath?: string; showSecrets?: unknown }): SecretMode {
  const value = profile.configPath !== undefined
    ? profile.showSecrets
    : setting(process.env.ADO_AXI_SHOW_SECRETS, "ADO_AXI_SHOW_SECRETS");
  if (value === undefined) return hosted() ? "legacy" : "hide";
  return value === true ? "show" : "hide";
}

const STRICTNESS: Readonly<Record<SecretMode, number>> = { show: 0, legacy: 1, hide: 2 };

/** A command that resolves several profiles follows the strictest of them. */
export function noteProfile(profile: { configPath?: string; showSecrets?: unknown }): void {
  const next = profileSecretMode(profile);
  if (mode === undefined || STRICTNESS[next] > STRICTNESS[mode]) mode = next;
}

export function secretMode(): SecretMode {
  return mode ?? (hosted() ? "legacy" : "hide");
}

export function resetSecretState(): void {
  mode = undefined;
  hidden = false;
}

/**
 * Decodes until nothing is left to decode. An invalid escape stays as it is and never stops the rest,
 * and every round shortens the text, so the loop ends.
 */
function decodeFully(path: string): string {
  const decodeRun = (run: string): string => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%[0-7][0-9a-f]/gi, (escape) => String.fromCharCode(parseInt(escape.slice(1), 16)));
    }
  };
  let decoded = path.split(/[?#]/, 1)[0]!;
  for (;;) {
    const next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, decodeRun);
    if (next === decoded) return decoded;
    decoded = next;
  }
}

/** Collapse spellings the service may treat alike before a route rule is checked. An encoded ? or # ends its segment. */
export function normalizeRoute(path: string): string {
  const segments: string[] = [];
  for (const part of decodeFully(path).toLowerCase().split(/[/\\]/)) {
    const segment = part.split(/[;?#]/, 1)[0]!.trim();
    if (segment === "..") segments.pop();
    // Any other segment counts for a following .., also one that is only blank or an encoded ? or #.
    else if (part !== "" && part !== ".") segments.push(segment);
  }
  return segments.map((segment) => withoutSuffixes(segment).replace(/^0+(?=\d)/, "")).filter((segment) => segment !== "").join("/");
}

/** A raw path that still holds .. or a backslash after decoding is refused before it is sent. */
export function assertPlainRoute(path: string): void {
  const decoded = decodeFully(path);
  // Build folder identifiers are backslash paths in an encoded route value.
  const backslash = decoded.includes("\\") && !/^_apis\/build\/folders\/%5c/i.test(path);
  if (backslash || decoded.split(/[/\\?#]/).some((segment) => segment.split(";", 1)[0]!.trim() === "..")) {
    throw new AxiError("raw api paths must not contain .. segments or backslashes, also when percent-encoded", "VALIDATION_ERROR", [
      "Send the resolved path instead",
    ]);
  }
}

/** Removes every trailing .json, dot, comma and white space in one pass from the end. */
function withoutSuffixes(segment: string): string {
  let end = segment.length;
  for (;;) {
    if (segment.endsWith(".json", end)) end -= 5;
    else if (/[.,\s]/.test(segment[end - 1] ?? "")) end--;
    else return segment.slice(0, end);
  }
}

/** With showSecrets off, a raw write whose answer is a new token is refused before it is sent. */
export function assertSecretResultAllowed(profile: { configPath?: string; showSecrets?: unknown }, method: string, path: string): void {
  if (["GET", "HEAD"].includes(method) || profileSecretMode(profile) !== "hide") return;
  // Only a path without .. has one meaning, so the route rule never has to guess what the service resolves.
  assertPlainRoute(path);
  if (!SECRET_RESULT_ROUTE.test(normalizeRoute(path))) return;
  throw new AxiError("this request answers with a new secret, which showSecrets off would hide", "SECRETS_HIDDEN", [
    "Set \"showSecrets\": true on the file profile, or ADO_AXI_SHOW_SECRETS=1 when no file profile is selected, to receive it",
  ]);
}


/** Marks vendor secrets by field name, a {name, value} pair with a secret name, and secrets inside strings. */
export function hideVendor(value: unknown): unknown {
  if (typeof value === "string") return hideStringSecrets(value);
  if (Array.isArray(value)) return value.map(hideVendor);
  if (!value || typeof value !== "object" || value instanceof Uint8Array) return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    const secret = isSecretField(key) || (key === "value"
      && (record.isSecret === true || (typeof record.name === "string" && isSecretField(record.name))));
    const readable = placeholder(child) || empty(child) || (typeof child === "string" && VARIABLE_REFERENCE.test(child.trim()));
    out[key] = secret && !readable ? HIDDEN : hideVendor(child);
  }
  return out;
}

function printText(value: string, notice: boolean): string {
  value = redactOwnText(value);
  if (!value.includes(HIDDEN_TEXT)) return value;
  if (notice) hidden = true;
  return value.split(HIDDEN_TEXT).join(REDACTED);
}

function print(value: unknown, notice: boolean): unknown {
  if (value === HIDDEN) {
    if (notice) hidden = true;
    return REDACTED;
  }
  if (typeof value === "string") return printText(value, notice);
  if (Array.isArray(value)) return value.map((child) => print(child, notice));
  if (!value || typeof value !== "object" || value instanceof Uint8Array) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [redactOwnText(key), print(child, notice)]));
}

const asText = (value: unknown): unknown => (value === HIDDEN ? HIDDEN_TEXT : Array.isArray(value) ? value.map(asText)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, asText(child)])) : value);

/**
 * Raw api text that parses as JSON, or as one JSON value per line, hides by field.
 * Any other text, cut or damaged JSON included, is printed with its secrets hidden by text patterns.
 * Hidden values stay markers until the output sink prints them, so a later cut decides the notice.
 */
export function hideRawJson(text: string): string {
  if (secretMode() !== "hide") return text;
  const body = text.replace(/^\uFEFF/, "");
  const mask = (json: string): string => JSON.stringify(asText(hideVendor(JSON.parse(json))));
  let out: string;
  try {
    out = mask(body);
  } catch {
    try {
      out = body.split(/\r?\n/).map((line) => (line.trim() ? mask(line) : line)).join("\n");
    } catch {
      return hideSecretText(text);
    }
  }
  return out.includes(HIDDEN_TEXT) ? out : text;
}

/** The sink for the tool's own local output, such as config list: only the own credential is hidden, and nothing adds a notice. */
export function presentLocal(output: unknown): unknown {
  return print(output, false);
}

/** The output sink: vendor secrets follow showSecrets, and the tool's own credential is always hidden. */
export function present(output: unknown, fresh = false): unknown {
  if (fresh) hidden = false;
  const current = secretMode();
  if (typeof output === "string") return printText(output, current === "hide");
  const shown = print(current === "hide" ? hideVendor(output) : output, current === "hide");
  if (!hidden || current !== "hide" || !shown || typeof shown !== "object" || Array.isArray(shown)) return shown;
  const record = shown as Record<string, unknown>;
  const help = Array.isArray(record.help) ? record.help : record.help === undefined ? [] : [record.help];
  return { ...record, help: [...help, SECRETS_HIDDEN] };
}
