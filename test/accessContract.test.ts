import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { afterAll, describe, expect, it, vi } from "vitest";
import { normalizeRoute, redactOwnText, registerOwnSecret, SECRETS_HIDDEN } from "../src/lib/secrets.js";

const PAT = "own-pat-9f8e7d6c5b4a3210";
const BASIC = Buffer.from(`:${PAT}`).toString("base64");
const dir = mkdtempSync(join(tmpdir(), "ado-access-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function profileFile(showSecrets?: boolean): string {
  const path = join(dir, `profile-${String(showSecrets)}.json`);
  writeFileSync(path, JSON.stringify({ defaultProfile: "artium", profiles: { artium: {
    org: "synthetic-org", project: "SyntheticProject", auth: "pat", patEnv: "ARTIUM_SECRET_0",
    ...(showSecrets === undefined ? {} : { showSecrets }),
  } } }));
  return path;
}

interface Run {
  env?: Record<string, string | undefined>;
  body?: unknown;
  status?: number;
  type?: string;
  file?: string;
}

function cli(argv: string[], options: Run = {}) {
  const { env = {}, body = {}, status = 200, type = "application/json", file } = options;
  const result = spawnSync(process.execPath, [
    "--import", "tsx", "--import", fileURLToPath(new URL("./fixtures/synthetic-answer.ts", import.meta.url)),
    fileURLToPath(new URL("../src/bin/ado-axi.ts", import.meta.url)), ...argv,
    ...(file ? [] : ["--org", "synthetic-org", "--project", "SyntheticProject"]),
  ], {
    encoding: "utf8", timeout: 10_000, input: "",
    env: {
      ...process.env, ADO_AXI_WRITES: undefined, ADO_AXI_READ_ONLY: undefined, ADO_AXI_HOSTED: undefined,
      ADO_AXI_SHOW_SECRETS: undefined, ADO_AXI_ORG: undefined, ADO_SYNTHETIC_ORG_PAT: undefined,
      ADO_AXI_PAT: PAT, ARTIUM_SECRET_0: PAT,
      ADO_AXI_CONFIG: file ?? join(dir, "absent.json"),
      SYNTHETIC_BODY: typeof body === "string" ? body : JSON.stringify(body),
      SYNTHETIC_STATUS: String(status), SYNTHETIC_TYPE: type,
      ...env,
    },
  });
  return { ...result, sent: result.stderr.split("\n").filter((line) => line.startsWith("sent ")), out: result.stdout };
}

const decoded = (result: { out: string }) => decode(result.out) as Record<string, unknown>;
const NAMED_WRITE = ["pipeline", "build", "tag", "add", "101", "--tag", "verified"];
const RAW_WRITE = ["api", "POST", "_apis/example", "--body", "{}"];
const VALUE_TYPES = { password: "synthetic-vendor-password", clientSecret: 7, secret: true, authorization: { scheme: "Basic" },
  privateKey: ["a", "b"], accessToken: "", refreshToken: null };

describe("one read/write choice", () => {
  const profiles = [
    { kind: "environment profile", file: undefined },
    { kind: "file profile", file: profileFile() },
  ];

  it.each(profiles)("allows writes with no setting for the $kind", ({ file }) => {
    for (const argv of [NAMED_WRITE, RAW_WRITE]) {
      const result = cli(argv, { file, body: { tags: ["verified"] } });
      expect(result.status, result.out).toBe(0);
      expect(result.sent.at(-1)).toMatch(/^sent (PUT|POST) /);
    }
  });

  it.each(profiles)("lets ADO_AXI_READ_ONLY win over ADO_AXI_WRITES=1 for the $kind", ({ file }) => {
    for (const argv of [NAMED_WRITE, RAW_WRITE, ["api", "_apis/example", "--method", "OPTIONS"]]) {
      const result = cli(argv, { file, env: { ADO_AXI_WRITES: "1", ADO_AXI_READ_ONLY: "1" } });
      expect(decoded(result)).toMatchObject({ code: "READ_ONLY" });
      expect(result.sent).toEqual([]);
    }
  });

  it.each(profiles)("refuses named and raw writes when ADO_AXI_WRITES=0 for the $kind", ({ file }) => {
    for (const argv of [NAMED_WRITE, RAW_WRITE]) {
      const result = cli(argv, { file, env: { ADO_AXI_WRITES: "0" } });
      expect(decoded(result)).toMatchObject({ code: "WRITES_DISABLED" });
      expect(result.sent).toEqual([]);
    }
  });

  it("keeps reads available when every write is refused", () => {
    const result = cli(["api", "_apis/example"], { env: { ADO_AXI_WRITES: "0", ADO_AXI_READ_ONLY: "1" }, body: { id: 1 } });
    expect(result.status).toBe(0);
    expect(result.sent).toHaveLength(1);
  });
});

describe("hosted runs keep today's behaviour", () => {
  const hosted = (env: Record<string, string> = {}) => ({ ADO_AXI_HOSTED: "1", ...env });
  const artium = profileFile();

  it("refuses a named write while ADO_AXI_WRITES is unset, before any request", () => {
    const result = cli(NAMED_WRITE, { file: artium, env: hosted() });
    expect(decoded(result)).toEqual({ error: "writes are disabled", code: "WRITES_DISABLED",
      help: ["Set ADO_AXI_WRITES=1 to enable write commands"] });
    expect(result.sent).toEqual([]);
  });

  it("sends a named write with ADO_AXI_WRITES=1, as Artium sets for named writes", () => {
    const result = cli(NAMED_WRITE, { file: artium, env: hosted({ ADO_AXI_WRITES: "1" }), body: { tags: ["verified"] } });
    expect(result.status, result.out).toBe(0);
    expect(result.sent.at(-1)).toMatch(/^sent PUT /);
  });

  it("sends raw writes with ADO_AXI_READ_ONLY=false and refuses them with true, as Artium sets for passthrough", () => {
    expect(cli(RAW_WRITE, { file: artium, env: hosted({ ADO_AXI_READ_ONLY: "false" }) }).sent).toHaveLength(1);
    const refused = cli(RAW_WRITE, { file: artium, env: hosted({ ADO_AXI_READ_ONLY: "true" }) });
    expect(decoded(refused)).toMatchObject({ code: "READ_ONLY" });
    expect(refused.sent).toEqual([]);
  });

  it("keeps raw OPTIONS a read under ADO_AXI_READ_ONLY=true", () => {
    const result = cli(["api", "_apis/example", "--method", "OPTIONS"], { file: artium, env: hosted({ ADO_AXI_READ_ONLY: "true" }) });
    expect(result.status, result.out).toBe(0);
    expect(result.sent).toEqual([expect.stringMatching(/^sent OPTIONS /)]);
  });

  it("keeps config init behind ADO_AXI_WRITES=1", () => {
    const result = cli(["config", "init", "--org", "synthetic-org"], { file: join(dir, "hosted-init.json"), env: hosted() });
    expect(decoded(result)).toMatchObject({ code: "WRITES_DISABLED" });
  });

  it("prints raw secret fields exactly as before when showSecrets is absent", () => {
    const body = { value: [VALUE_TYPES], count: 1 };
    const result = cli(["api", "_apis/example"], { file: artium, env: hosted(), body });
    expect(decoded(result)).toEqual({ request: { method: "GET", url: expect.any(String) }, count: 1, value: [VALUE_TYPES] });
  });

  it("prints audit masking exactly as before, without a notice, when showSecrets is absent", () => {
    const endpoint = { id: "e1", name: "Synthetic", authorization: { parameters: { password: "x" } }, data: {}, url: "https://example.com" };
    const result = cli(["service-endpoint", "show", "e1"], { file: artium, env: hosted(), body: endpoint });
    expect(decoded(result)).toEqual({ endpoint: { id: "e1", name: "Synthetic", authorization: "***", data: "***", url: "***" } });
  });

  it("sends token-creating raw writes when showSecrets is absent", () => {
    const result = cli(["api", "POST", "_apis/tokens/pats", "--body", "{}"], { file: artium, env: hosted(), body: { patToken: { token: "synthetic-new-token" } } });
    expect(result.sent).toHaveLength(1);
    expect(result.out).toContain("synthetic-new-token");
  });

  it("hides with an explicit showSecrets false and shows with true", () => {
    const body = { password: "synthetic-vendor-password" };
    const off = cli(["api", "_apis/example"], { file: profileFile(false), env: hosted(), body });
    expect(decoded(off)).toMatchObject({ response: { password: "***" }, help: [SECRETS_HIDDEN] });
    const on = cli(["api", "_apis/example"], { file: profileFile(true), env: hosted(), body });
    expect(decoded(on)).toEqual({ request: expect.any(Object), response: body });
  });
});

describe("secrets switch", () => {
  it("hides every value type under a secret field except empty values, and says once how to show them", () => {
    const result = cli(["api", "_apis/example"], { body: { value: [VALUE_TYPES, { nested: VALUE_TYPES }] } });
    const output = decoded(result);
    const hidden = { ...Object.fromEntries(Object.keys(VALUE_TYPES).map((key) => [key, "***"])), accessToken: "", refreshToken: null };
    expect(output).toMatchObject({ value: [hidden, { nested: hidden }] });
    expect(output.help).toEqual([SECRETS_HIDDEN]);
  });

  it("hides a secret variable value and leaves other values", () => {
    const result = cli(["api", "_apis/example"], { body: { variables: { a: { value: "plain", isSecret: false }, b: { value: "hidden-value", isSecret: true } } } });
    expect(decoded(result)).toMatchObject({ response: { variables: { a: { value: "plain" }, b: { value: "***" } } } });
  });

  it("adds no notice when field selection drops the secret", () => {
    const result = cli(["api", "_apis/example", "--fields", "id"], { body: { value: [{ id: 1, password: "x" }] } });
    expect(decoded(result)).toEqual({ request: expect.any(Object), count: 1, value: [{ id: 1 }] });
  });

  it("adds no notice to an audit list whose selected fields hold no masked value", () => {
    const body = { value: [{ id: "e1", name: "Synthetic", isReady: true, authorization: { scheme: "Basic" } }] };
    const result = cli(["service-endpoint", "list", "--fields", "id,name"], { body });
    expect(decoded(result)).not.toHaveProperty("help");
  });

  it("adds the notice to an audit read that prints a masked value", () => {
    const body = { id: "e1", name: "Synthetic", authorization: { scheme: "Basic" } };
    expect(decoded(cli(["service-endpoint", "show", "e1"], { body }))).toMatchObject({ help: [SECRETS_HIDDEN] });
  });

  it("shows vendor secrets with ADO_AXI_SHOW_SECRETS=1 for an environment profile", () => {
    const body = { password: "synthetic-vendor-password", nested: { accessToken: 7 } };
    expect(decoded(cli(["api", "_apis/example"], { env: { ADO_AXI_SHOW_SECRETS: "1" }, body }))).toEqual({ request: expect.any(Object), response: body });
    const endpoint = { id: "e1", authorization: { scheme: "Basic" }, data: { k: "v" }, url: "https://example.com" };
    expect(decoded(cli(["service-endpoint", "show", "e1"], { env: { ADO_AXI_SHOW_SECRETS: "1" }, body: endpoint }))).toEqual({ endpoint });
  });

  it("uses the file field and ignores ADO_AXI_SHOW_SECRETS for a file profile", () => {
    const body = { password: "synthetic-vendor-password" };
    const result = cli(["api", "_apis/example"], { file: profileFile(), env: { ADO_AXI_SHOW_SECRETS: "1" }, body });
    expect(decoded(result)).toMatchObject({ response: { password: "***" } });
  });

  it("hides secrets in write results", () => {
    const result = cli(RAW_WRITE, { body: { id: 1, clientSecret: "synthetic-vendor-secret" } });
    expect(decoded(result)).toMatchObject({ response: { id: 1, clientSecret: "***" }, help: [SECRETS_HIDDEN] });
  });

  it.each([
    "_apis/tokens/pats", "_apis/Tokens/PATs/", "_apis//tokens/pats", "_apis/tokens/pats.json", "_apis/tokens/pats.",
    "_apis/tokens%2Fpats", "SyntheticProject/_apis/tokens/pats", "_apis/token/sessiontokens",
    "_apis/distributedtask/hubs/build/plans/p1/jobs/j1/oidctoken",
  ])("refuses a token-creating write to %s before sending while secrets are hidden", (path) => {
    const result = cli(["api", "POST", path, "--body", "{}"]);
    expect(decoded(result)).toMatchObject({ code: "SECRETS_HIDDEN" });
    expect(result.sent).toEqual([]);
  });

  it("sends a token-creating write with showSecrets on and a token read with it off", () => {
    const body = { patToken: { token: "synthetic-new-token" } };
    const on = cli(["api", "POST", "_apis/tokens/pats", "--body", "{}"], { env: { ADO_AXI_SHOW_SECRETS: "1" }, body });
    expect(on.out).toContain("synthetic-new-token");
    const read = cli(["api", "_apis/tokens/pats"], { body: { patTokens: [{ displayName: "x" }] } });
    expect(read.sent).toHaveLength(1);
    expect(decoded(read)).toMatchObject({ response: { patTokens: [{ displayName: "x" }] } });
  });

  it("hides a new token in a token answer and keeps ACL tokens, which are namespace paths", () => {
    const body = { patToken: { token: "synthetic-new-token" }, acl: { token: "repoV2/p/r" } };
    const result = cli(["api", "_apis/example"], { body });
    expect(decoded(result)).toMatchObject({ response: { patToken: "***", acl: { token: "repoV2/p/r" } } });
  });

  it("does not refuse credential fields in raw write bodies", () => {
    const result = cli(["api", "POST", "_apis/serviceendpoint/endpoints", "--body", JSON.stringify({ authorization: { parameters: { password: "x" } } })]);
    expect(result.sent).toHaveLength(1);
  });

  it.each([
    { kind: "a byte order mark", text: `\uFEFF${JSON.stringify({ password: "synthetic-vendor-password" })}` },
    { kind: "one JSON value per line", text: `${JSON.stringify({ id: 1 })}\n${JSON.stringify({ accessToken: "synthetic-vendor-token" })}\n` },
  ])("masks raw JSON text with $kind", ({ text }) => {
    const result = cli(["api", "_apis/example", "--raw"], { body: text, type: "text/plain" });
    expect(result.out).not.toMatch(/synthetic-vendor-(password|token)/);
    expect(decoded(result)).toMatchObject({ help: [SECRETS_HIDDEN] });
  });

  it("prints raw text that only starts like JSON with its secrets hidden, and leaves plain text alone", () => {
    const broken = cli(["api", "_apis/example", "--raw"], { body: '{"password":"synthetic-vendor-password", oops', type: "text/plain" });
    expect(decoded(broken)).toEqual({ request: expect.any(Object), response: '{"password":"***", oops', help: [SECRETS_HIDDEN] });
    const plain = cli(["api", "_apis/example", "--raw"], { body: "the password was reset, see password policy", type: "text/plain" });
    expect(decoded(plain)).toEqual({ request: expect.any(Object), response: "the password was reset, see password policy" });
  });
});

describe("the tool's own credential", () => {
  const offset = (n: number) => Buffer.concat([Buffer.alloc(n, 0x41), Buffer.from(PAT)]).toString("base64");
  const forms = [PAT, BASIC, `Basic ${BASIC}`, encodeURIComponent(`${PAT}/x`), JSON.stringify(PAT), offset(1), offset(2),
    offset(1).replaceAll("+", "-").replaceAll("/", "_")];

  it.each([{ mode: "off", env: {} }, { mode: "on", env: { ADO_AXI_SHOW_SECRETS: "1" } }])("is never printed with secrets $mode", ({ env }) => {
    const body = { echoed: forms, authorization: `Basic ${BASIC}` };
    const result = cli(["api", "_apis/example"], { env, body });
    expect(result.status).toBe(0);
    expect(result.out).not.toContain(PAT);
    expect(result.out).not.toContain(BASIC);
    expect(result.out).not.toContain(Buffer.from(PAT).toString("base64").slice(4, 24));
  });

  it("is never printed in an error text, even when the vendor message is cut", () => {
    const result = cli(["api", "_apis/example"], { status: 500, body: `${"x".repeat(390)}${PAT}`, type: "text/plain" });
    expect(result.out).not.toContain(PAT.slice(0, 10));
  });

  it("is masked before truncation, so a cut never leaves part of it", () => {
    const result = cli(["api", "_apis/example", "--raw"], { body: `${"x".repeat(3990)}${PAT}`, type: "text/plain" });
    expect(result.out).not.toContain(PAT.slice(0, 10));
  });
});

describe("route normalizer and secret cache", () => {
  it.each([
    ["_apis/Tokens/PATs/", "_apis/tokens/pats"],
    ["_apis//tokens/./pats", "_apis/tokens/pats"],
    ["_apis/tokens%2Fpats?x=1", "_apis/tokens/pats"],
    ["_apis/tokens/pats.json", "_apis/tokens/pats"],
    ["_apis/tokens/pats., ", "_apis/tokens/pats"],
    ["_apis/items/007", "_apis/items/7"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeRoute(input)).toBe(expected);
  });

  it("sorts the registered secrets once across many redactions", () => {
    for (let index = 0; index < 2_000; index++) registerOwnSecret(`synthetic-cache-secret-${index.toString().padStart(5, "0")}`);
    redactOwnText("warm");
    const sort = vi.spyOn(Array.prototype, "sort");
    try {
      for (let index = 0; index < 50; index++) redactOwnText(`text with synthetic-cache-secret-00042 ${index}`);
      expect(sort).not.toHaveBeenCalled();
    } finally {
      sort.mockRestore();
    }
  });

  it("redacts a large text against many registered secrets in linear time", () => {
    for (let index = 0; index < 5_000; index++) registerOwnSecret(`synthetic-speed-secret-${index.toString().padStart(5, "0")}`);
    const text = "-eyJ ".repeat(40_000) + "synthetic-speed-secret-04999";
    const started = performance.now();
    const output = redactOwnText(text);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(output.endsWith("***")).toBe(true);
  });
});

const hostedEnv = (): Record<string, string> => ({ ADO_AXI_HOSTED: "1" });
const artiumFile = profileFile();

describe("one secret matcher for raw and audit output", () => {
  const secrets = {
    basicAuthPassword: "synthetic-v1", sshPrivateKey: "synthetic-v2", webhookSecret: "synthetic-v3", credential: "synthetic-v4",
    apiKey: "synthetic-v5", connectionString: "synthetic-v6", accountKey: "synthetic-v7", sessionToken: "synthetic-v8",
    apiToken: "synthetic-v9", patToken: "synthetic-v10", oidcToken: "synthetic-v11", alternateToken: "synthetic-v12",
    httpHeaders: [{ name: "Authorization", value: "Bearer synthetic-v13" }], headers: { Authorization: "Basic synthetic-v14" },
    remote: "https://user:synthetic-v15@example.com/repo", note: "Authorization: Bearer synthetic-v16",
    capabilities: { "Agent.Name": "synthetic-agent", password: "synthetic-v17" },
  };
  const readable = { isSecret: true, token: "repoV2/p/r", continuationToken: "synthetic-next", resourceVersion: 3,
    keyVaultName: "synthetic-vault", authorizationId: "synthetic-auth-id", credentialType: "synthetic-type" };

  it("hides every secret name in raw output and keeps names that describe a secret but hold none", () => {
    const result = cli(["api", "_apis/example"], { body: { ...secrets, ...readable } });
    expect(result.out).not.toMatch(/synthetic-v\d+/);
    expect(decoded(result)).toMatchObject({ response: { ...readable, capabilities: { "Agent.Name": "synthetic-agent", password: "***" } }, help: [SECRETS_HIDDEN] });
  });

  it("keeps a hosted run without showSecrets exactly as before", () => {
    const result = cli(["api", "_apis/example"], { file: artiumFile, env: hostedEnv(), body: { webhookSecret: "synthetic-hosted" } });
    expect(decoded(result)).toEqual({ request: expect.any(Object), response: { webhookSecret: "synthetic-hosted" } });
  });
});

describe("signed links", () => {
  it.each(["sig", "SIG", "Sig"])("hide the %s= value and keep the rest of the URL", (name) => {
    const body = { downloadUrl: `https://example.com/a?sv=1&${name}=synthetic-signature&se=2`, downloadLink: `https://example.com/b?${name}=synthetic-signature` };
    const result = cli(["api", "_apis/example"], { body });
    expect(result.out).not.toContain("synthetic-signature");
    expect(decoded(result)).toMatchObject({ response: { downloadUrl: `https://example.com/a?sv=1&${name}=***&se=2`, downloadLink: `https://example.com/b?${name}=***` } });
  });
});

describe("raw text that is not JSON", () => {
  it.each([
    ["JSONC", '{\n  // a comment\n  "name": "synthetic"\n}'],
    ["a log", "[INFO] build started\n[INFO] build finished"],
    ["a Markdown link", "[docs](https://example.com/docs)"],
  ])("prints %s unchanged without a notice", (_kind, text) => {
    const result = cli(["api", "_apis/example", "--raw"], { body: text, type: "text/plain" });
    expect(decoded(result)).toEqual({ request: expect.any(Object), response: text });
  });

  it("hides secrets in text by pattern and says so", () => {
    const text = ['// settings', '"password": "synthetic-t1"', "client_secret=synthetic-t2", "Authorization: Bearer synthetic-t3",
      "https://example.com/x?sig=synthetic-t4", "https://user:synthetic-t5@example.com", "-----BEGIN PRIVATE KEY-----\nsynthetic-t6\n-----END PRIVATE KEY-----",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.synthetic-t7"].join("\n");
    const result = cli(["api", "_apis/example", "--raw"], { body: text, type: "text/plain" });
    expect(result.out).not.toMatch(/synthetic-t\d/);
    expect(decoded(result)).toMatchObject({ help: [SECRETS_HIDDEN] });
    expect(String(decoded(result).response)).toContain("// settings");
  });

  it("hides secrets in cut JSON that the server labels as JSON", () => {
    const result = cli(["api", "_apis/example", "--raw"], { body: '{"id": "synthetic-id", "password": "synthetic-cut', type: "application/json" });
    expect(result.out).not.toContain("synthetic-cut");
    expect(result.out).toContain("synthetic-id");
  });

  it("keeps harmless fields of JSON that starts with a byte order mark", () => {
    const result = cli(["api", "_apis/example", "--raw"], { body: `\uFEFF${JSON.stringify({ id: "synthetic-harmless", password: "synthetic-vendor-password" })}`, type: "text/plain" });
    expect(result.out).toContain("synthetic-harmless");
    expect(result.out).not.toContain("synthetic-vendor-password");
  });

  it("decides the notice from the printed output, so a hidden value cut away adds none", () => {
    const result = cli(["api", "_apis/example", "--raw"], { body: JSON.stringify({ note: "x".repeat(4100), password: "synthetic-beyond-cut" }), type: "text/plain" });
    expect(result.out).not.toContain("synthetic-beyond-cut");
    expect(result.out).not.toContain(SECRETS_HIDDEN.slice(0, 40));
  });

  it("hides secrets in a vendor error body", () => {
    for (const status of [400, 500]) {
      const result = cli(["api", "_apis/example"], { status, body: "request failed: password=synthetic-error-secret", type: "text/plain" });
      expect(result.out).not.toContain("synthetic-error-secret");
      expect(decoded(result).help).toContain(SECRETS_HIDDEN);
    }
  });

  it("scans 1 MB of adversarial text in linear time", async () => {
    const { hideSecretText } = await import("../src/lib/secrets.js");
    const inputs = [`${"eyJ-".repeat(250_000)}`, `${"eyJaaaa.".repeat(125_000)}`, `${"a".repeat(1_000_000)}=`, `${"https://".repeat(125_000)}`,
      `${'"password":"'.repeat(80_000)}`, `${"-----BEGIN PRIVATE KEY-----".repeat(40_000)}`, `${"authorization: ".repeat(60_000)}`];
    for (const text of inputs) {
      const started = performance.now();
      hideSecretText(text);
      expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(1_000);
    }
  });
});

describe("route rules and many secrets", () => {
  it.each(["_apis/tokens%252Fpats", "_apis/tokens.json.json/pats", "_apis/tokens;x=1/pats", "_apis/delegatedauthorization/sessiontokens"])(
    "refuses a token-creating write to %s while secrets are hidden", (path) => {
      const result = cli(["api", "POST", path, "--body", "{}"]);
      expect(decoded(result)).toMatchObject({ code: "SECRETS_HIDDEN" });
      expect(result.sent).toEqual([]);
    });

  it("redacts 1 MB quickly with many registered secrets", () => {
    for (let index = 0; index < 5_000; index++) registerOwnSecret(`synthetic-many-secret-${index.toString().padStart(5, "0")}`);
    const text = `${"synthetic-many-secret-x ".repeat(43_000)}synthetic-many-secret-00042`;
    const started = performance.now();
    const out = redactOwnText(text);
    expect(performance.now() - started).toBeLessThan(500);
    expect(out.endsWith("***")).toBe(true);
  });
});

describe("hosted write refusals", () => {
  it.each([undefined, "", "0", "false", "true", "yes"])("print release 1.x help for ADO_AXI_WRITES=%s", (value) => {
    const result = cli(NAMED_WRITE, { file: artiumFile, env: { ...hostedEnv(), ADO_AXI_WRITES: value } });
    expect(decoded(result)).toMatchObject({ code: "WRITES_DISABLED", help: ["Set ADO_AXI_WRITES=1 to enable write commands"] });
  });
});

describe("the tool's own credential in every encoded form", () => {
  const SPECIAL = 'own+pat/"quoted"&9f8e7d6c5b4a';
  const core = (offset: number) => Buffer.concat([Buffer.alloc(offset), Buffer.from(SPECIAL)]).toString("base64")
    .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + Buffer.byteLength(SPECIAL)) * 8) / 6));
  const forms = [0, 1, 2].flatMap((offset) => [core(offset), core(offset).replaceAll("+", "-").replaceAll("/", "_")])
    .concat([encodeURIComponent(SPECIAL), encodeURIComponent(SPECIAL).toLowerCase(), JSON.stringify(SPECIAL).slice(1, -1)]);

  it.each(forms.map((form, index) => [index, form]))("hides form %s inside longer text", (_index, form) => {
    const result = cli(["api", "_apis/example", "--raw"], { body: `before${form}after`, type: "text/plain", env: { ADO_AXI_PAT: SPECIAL, ADO_AXI_SHOW_SECRETS: "1" } });
    expect(String(decoded(result).response)).toBe("before***after");
  });
});

describe("local output and raw paths", () => {
  it("config list prints the name of its environment variable and no notice", () => {
    const result = cli(["config", "list"], { file: profileFile() });
    expect(result.out).toContain("$ARTIUM_SECRET_0");
    expect(result.out).not.toContain(SECRETS_HIDDEN);
  });

  it("refuses a raw path with an encoded .. before it is sent, but a hosted run sends it as before", () => {
    const refused = cli(["api", "_apis/wit/%252e%252e/projects"]);
    expect(decoded(refused)).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(refused.sent).toEqual([]);
    const hostedRun = cli(["api", "_apis/wit/%252e%252e/projects"], { env: hostedEnv() });
    expect(hostedRun.sent).toHaveLength(1);
  });
});
