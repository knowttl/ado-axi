import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/auth.js", () => ({ resolveCredential: vi.fn(async () => ({ header: "Bearer test" })) }));
vi.mock("../src/lib/stdin.js", () => ({ readStdinIfPiped: vi.fn(async () => undefined) }));

import { apiCommand } from "../src/commands/api.js";
import { resolveCredential } from "../src/lib/auth.js";
import { readStdinIfPiped } from "../src/lib/stdin.js";

let dir: string;
const mockCredential = vi.mocked(resolveCredential);
const mockFetch = vi.fn();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ado-axi-api-"));
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({
    defaultProfile: "other",
    profiles: {
      other: { org: "other-org", project: "Wrong Project", auth: "az" },
      acme: { org: "acme", project: "Default Project", auth: "pat", patEnv: "ACME_PAT" },
    },
  }));
  vi.stubEnv("ADO_AXI_CONFIG", file);
  vi.stubEnv("ADO_AXI_ORG", "other-org");
  vi.stubEnv("ADO_AXI_PROJECT", "Environment Project");
  vi.stubEnv("ADO_AXI_WRITES", undefined);
  vi.stubEnv("ADO_AXI_READ_ONLY", undefined);
  mockCredential.mockClear();
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(new Response(JSON.stringify({ value: [] }), { status: 200 }));
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("api URL context", () => {
  it.each(["dev.azure.com", "vsrm.dev.azure.com", "vssps.dev.azure.com", "almsearch.dev.azure.com"])(
    "uses URL context and matching profile auth on %s",
    async (host) => {
      const url = `https://${host}/acme/URL%20Project/_apis/example/items?api-version=7.1-preview.1`;
      const result = await apiCommand(["GET", url, "--query", "name=a%26b"]);
      expect(mockFetch.mock.calls[0]?.[0]).toBe(`${url}&name=a%26b`);
      expect(mockCredential).toHaveBeenCalledWith(expect.objectContaining({
        org: "acme", project: "URL Project", auth: "pat", patEnv: "ACME_PAT",
      }));
      expect(result.request).toEqual({ method: "GET", url: `${url}&name=a%26b` });
    },
  );

  it("keeps an org-level URL org-level despite environment and profile projects", async () => {
    await apiCommand(["https://dev.azure.com/acme/_apis/projects"]);
    expect(mockFetch.mock.calls[0]?.[0]).toBe("https://dev.azure.com/acme/_apis/projects?api-version=7.1");
    expect(mockCredential).toHaveBeenCalledWith(expect.objectContaining({ org: "acme", project: undefined }));
  });

  it("accepts matching explicit selectors and preserves a mutation body", async () => {
    const body = [{ op: "test", path: "/rev", value: 7 }];
    await apiCommand([
      "PATCH", "https://dev.azure.com/acme/Project/_apis/wit/workitems/42",
      "--org", "https://dev.azure.com/acme", "--project", "Project", "--profile", "acme", "--host", "dev",
      "--content-type", "json-patch", "--body", JSON.stringify(body),
    ]);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://dev.azure.com/acme/Project/_apis/wit/workitems/42?api-version=7.1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify(body), headers: expect.objectContaining({
        "Content-Type": "application/json-patch+json",
      }) }),
    );
  });

  it.each([
    ["--org", "other-org"], ["--project", "Other"], ["--host", "vsrm"],
    ["--profile", "other"], ["--no-project"], ["--api-version", "6.0"],
    ["--query", "api-version=6.0"], ["--limit", "5"],
  ])("rejects conflicting flags %j before acquiring credentials", async (...flags) => {
    await expect(apiCommand([
      "https://dev.azure.com/acme/Project/_apis/example/items?api-version=7.1&$top=10", ...flags,
    ])).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("conflicts") });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects --project on an org-level URL rather than changing scope", async () => {
    await expect(apiCommand(["https://dev.azure.com/acme/_apis/projects", "--project", "Project"])).rejects.toMatchObject({
      code: "VALIDATION_ERROR", message: expect.stringContaining("--project conflicts"),
    });
    expect(mockCredential).not.toHaveBeenCalled();
  });

  it("still accepts relative paths containing slashes and an org URL", async () => {
    await apiCommand(["_apis/wiki/wikis", "--org", "https://dev.azure.com/acme", "--project", "Project"]);
    expect(mockFetch.mock.calls[0]?.[0]).toBe("https://dev.azure.com/acme/Project/_apis/wiki/wikis?api-version=7.1");
  });
});

describe("api URL validation", () => {
  it.each([
    "https://example.com/acme/Project/_apis/projects",
    "https://dev.azure.com.example.com/acme/_apis/projects",
    "http://dev.azure.com/acme/_apis/projects",
    "https:dev.azure.com/acme/../other-org/_apis/projects",
    "https:///dev.azure.com/acme/../other-org/_apis/projects",
    "https://user:password@dev.azure.com/acme/_apis/projects",
    "https://dev.azure.com:8443/acme/_apis/projects",
    "https://dev.azure.com/acme/_apis/projects#fragment",
    "https://dev.azure.com/acme/_apis/projects?api-version=6.0&api-version=7.1",
    "https://dev.azure.com/acme/Project/_git/repo",
    "https://dev.azure.com/acme/Project/%2e%2e/_apis/projects",
    "https://dev.azure.com/acme/Project%2FOther/_apis/projects",
    "https://dev.azure.com/acme/Project%ZZ/_apis/projects",
    "//example.com/_apis/projects",
    "C:\\Program Files\\Git\\_apis\\projects",
    "../other-org/_apis/projects",
  ])("rejects unsafe or malformed input %s locally", async (input) => {
    await expect(apiCommand([input])).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("api writes", () => {
  const payload = { name: "synthetic" };
  const writes = [
    { argv: ["POST", "_apis/example/items"], method: "POST" },
    { argv: ["PATCH", "_apis/example/items/7"], method: "PATCH" },
    { argv: ["PUT", "_apis/example/items/7"], method: "PUT" },
    { argv: ["DELETE", "_apis/example/items/7"], method: "DELETE" },
    { argv: ["_apis/example/items/7", "--method", "patch"], method: "PATCH" },
    { argv: ["_apis/example/items"], method: "POST" },
  ];

  it.each(writes)("sends $method for $argv without enabling writes", async ({ argv, method }) => {
    const result = await apiCommand([...argv, "--body", JSON.stringify(payload)]);
    const url = `https://dev.azure.com/other-org/Environment%20Project/${argv.find((arg) => arg.startsWith("_apis/"))}?api-version=7.1`;
    expect(mockFetch).toHaveBeenCalledWith(url, expect.objectContaining({ method, body: JSON.stringify(payload) }));
    expect(result.request).toEqual({ method, url });
  });

  it("sends implicit POST from piped stdin without enabling writes", async () => {
    vi.mocked(readStdinIfPiped).mockResolvedValueOnce(Buffer.from("synthetic-bytes"));
    await apiCommand(["_apis/example/items", "--content-type", "text"]);
    expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining("/_apis/example/items?"), expect.objectContaining({
      method: "POST", body: Buffer.from("synthetic-bytes"),
    }));
  });

  it.each(["0", "false", ""])("sends writes when ADO_AXI_READ_ONLY is %j", async (value) => {
    vi.stubEnv("ADO_AXI_READ_ONLY", value);
    await apiCommand(["DELETE", "_apis/example/items/7"]);
    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: "DELETE" }));
  });

  it.each(writes.flatMap((write) => ["1", "true", "True"].map((value) => ({ ...write, value }))))(
    "refuses $method for $argv when ADO_AXI_READ_ONLY is $value",
    async ({ argv, value }) => {
      vi.stubEnv("ADO_AXI_READ_ONLY", value);
      vi.stubEnv("ADO_AXI_WRITES", "1");
      await expect(apiCommand([...argv, "--body", JSON.stringify(payload)])).rejects.toMatchObject({
        code: "READ_ONLY", message: "writes are refused in read-only mode",
      });
      expect(mockCredential).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it("rejects an unrecognised ADO_AXI_READ_ONLY value before sending a write", async () => {
    vi.stubEnv("ADO_AXI_READ_ONLY", "yes");
    await expect(apiCommand(["POST", "_apis/example/items"])).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["GET", "HEAD"])("still sends %s when ADO_AXI_READ_ONLY is set", async (method) => {
    vi.stubEnv("ADO_AXI_READ_ONLY", "1");
    await apiCommand([method, "_apis/example/items"]);
    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method }));
  });
});

describe("api requests", () => {
  it("follows header and body continuation tokens while preserving pages", async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ value: [1] }), { headers: { "x-ms-continuationtoken": "first" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [2], continuationToken: "second" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [3], continuationToken: null })));
    const result = await apiCommand(["_apis/example", "--paginate", "--query", "filter=yes"]);
    expect(result.pages).toEqual([{ value: [1] }, { value: [2], continuationToken: "second" }, { value: [3], continuationToken: null }]);
    expect(new URL(mockFetch.mock.calls[1]![0]).searchParams.get("continuationToken")).toBe("first");
    expect(new URL(mockFetch.mock.calls[2]![0]).searchParams.get("filter")).toBe("yes");
    expect(new URL(mockFetch.mock.calls[2]![0]).searchParams.get("continuationToken")).toBe("second");
  });

  it("rejects repeated continuation tokens", async () => {
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ continuationToken: "same" })));
    await expect(apiCommand(["_apis/example", "--paginate"])).rejects.toMatchObject({ code: "API_ERROR" });
  });

  it("sends input file bytes with the requested content type", async () => {
    const file = join(dir, "payload");
    writeFileSync(file, Buffer.from([0, 255, 42]));
    await apiCommand(["_apis/example", "--input", file, "--content-type", "application/octet-stream"]);
    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      method: "POST", body: Buffer.from([0, 255, 42]), headers: expect.objectContaining({ "Content-Type": "application/octet-stream" }),
    }));
  });

  it.each([
    ["HEAD", "_apis/example"],
    ["head", "_apis/example", "--raw"],
    ["https://dev.azure.com/acme/_apis/example", "--method", "HEAD"],
    ["_apis/example", "--method", "head", "--raw"],
  ])("returns HEAD response headers without enabling writes for %j", async (...argv) => {
    vi.stubEnv("ADO_AXI_WRITES", "0");
    mockFetch.mockResolvedValue(new Response(null, { headers: { ETag: '"revision-7"', "Content-Length": "42" } }));
    const result = await apiCommand(argv);
    expect(result).toEqual({
      request: { method: "HEAD", url: expect.any(String) },
      headers: { etag: '"revision-7"', "content-length": "42" },
    });
    expect(mockFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: "HEAD" }));
  });

  it("reports a wrong path as NOT_FOUND with the _apis/ hint instead of AUTH_REQUIRED (#22)", async () => {
    mockFetch.mockImplementation(async (url: string) => url.includes("/_apis/connectionData?")
      ? Response.json({ authenticatedUser: { descriptor: "Microsoft.IdentityModel.Claims.ClaimsIdentity;example-user" } })
      : new Response("<title>Azure DevOps Services | Sign In</title>", { headers: { "content-type": "text/html" } }));

    await expect(apiCommand(["pipelines", "--limit", "1"])).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "not found: /other-org/Environment%20Project/pipelines",
      suggestions: expect.arrayContaining([expect.stringContaining("paths start with _apis/")]),
    });
  });

  it("reports a bodyless HEAD sign-in redirect as NOT_FOUND with the _apis/ hint (#22)", async () => {
    const signIn = new Response(null, { headers: { "content-type": "text/html" } });
    Object.defineProperties(signIn, {
      redirected: { value: true },
      url: { value: "https://spsprodcus2.vssps.visualstudio.com/_signin" },
    });
    mockFetch.mockResolvedValueOnce(signIn)
      .mockResolvedValueOnce(Response.json({
        authenticatedUser: { descriptor: "Microsoft.IdentityModel.Claims.ClaimsIdentity;example-user" },
      }));

    await expect(apiCommand(["HEAD", "pipelines"])).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "not found: /other-org/Environment%20Project/pipelines",
      suggestions: expect.arrayContaining([expect.stringContaining("paths start with _apis/")]),
    });
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      "https://dev.azure.com/other-org/_apis/connectionData?api-version=7.1-preview",
      expect.objectContaining({ method: "GET", headers: expect.objectContaining({ Authorization: "Bearer test" }) }),
    );
  });

  const artifactZip = ["_apis/build/builds/42/artifacts", "--query", "artifactName=drop&$format=zip", "--raw"];
  const artifactContent = "https://artprodcus3.artifacts.visualstudio.com/org-id/project-id/_apis/artifact/drop/content?format=zip";
  const signInRedirect = (body: string | null, url: string) => {
    const response = new Response(body, { status: 203, headers: { "content-type": "text/html" } });
    Object.defineProperties(response, { redirected: { value: true }, url: { value: url } });
    return response;
  };
  const workingCredential = () => Response.json({
    authenticatedUser: { descriptor: "Microsoft.IdentityModel.Claims.ClaimsIdentity;example-user" },
  });

  it.each([
    ["redirect to sign-in for the artifact host", signInRedirect(null,
      `https://spsprodcus3.vssps.visualstudio.com/_signin?realm=artprodcus3.artifacts.visualstudio.com&reply_to=${encodeURIComponent(artifactContent)}&redirect=1`)],
    ["sign-in page served by the artifact host", signInRedirect("<title>Azure DevOps Services | Sign In</title>", artifactContent)],
  ])("reports an artifact zip download %s as AUTH_REQUIRED, not NOT_FOUND (#27)", async (_kind, signIn) => {
    mockFetch.mockResolvedValueOnce(signIn).mockResolvedValueOnce(workingCredential());

    const error = await apiCommand(artifactZip).catch((err: unknown) => err);

    expect(error).toMatchObject({
      code: "AUTH_REQUIRED",
      suggestions: expect.arrayContaining([expect.stringContaining("artprodcus3.artifacts.visualstudio.com")]),
    });
    expect((error as { suggestions: string[] }).suggestions.join("\n")).not.toContain("paths start with _apis/");
  });

  it("still reports an unknown raw path redirected to sign-in for the same host as NOT_FOUND (#27)", async () => {
    mockFetch.mockResolvedValueOnce(signInRedirect(null,
      `https://spsprodcus5.vssps.visualstudio.com/_signin?realm=dev.azure.com&reply_to=${encodeURIComponent("https://dev.azure.com/other-org/Environment%20Project/pipelines")}&redirect=1`))
      .mockResolvedValueOnce(workingCredential());

    await expect(apiCommand(["pipelines", "--raw"])).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "not found: /other-org/Environment%20Project/pipelines",
      suggestions: expect.arrayContaining([expect.stringContaining("paths start with _apis/")]),
    });
  });

  it("rejects pagination on writes before contacting Azure DevOps", async () => {
    await expect(apiCommand(["POST", "_apis/example", "--paginate"])).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("api output fields and body validation (issue #23)", () => {
  const environments = {
    count: 2,
    value: [
      { id: 1, name: "prod", description: "Production", createdBy: { displayName: "A" }, lastModifiedOn: "2026-11-01" },
      { id: 2, name: "test", description: "Test", createdBy: { displayName: "B" }, lastModifiedOn: "2026-11-02" },
    ],
  };

  it("keeps only the requested fields of each listed item", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify(environments)));
    const result = await apiCommand(["_apis/distributedtask/environments", "--fields", "id,name", "--limit", "50"]);
    expect(result.count).toBe(2);
    expect(result.value).toEqual([{ id: 1, name: "prod" }, { id: 2, name: "test" }]);
  });

  it("keeps only the requested fields of a single object response", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify(environments.value[0])));
    const result = await apiCommand(["_apis/distributedtask/environments/1", "--fields", "name,description"]);
    expect(result.response).toEqual({ name: "prod", description: "Production" });
  });

  it("projects collection and standalone pages while preserving continuation tokens", async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ value: [environments.value[0]], continuationToken: "next" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...environments.value[1], continuationToken: "last" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...environments.value[1], continuationToken: null })));
    const result = await apiCommand(["_apis/distributedtask/environments", "--paginate", "--fields", "id"]);
    expect(result.pages).toEqual([
      { value: [{ id: 1 }], continuationToken: "next" },
      { id: 2, continuationToken: "last" },
      { id: 2, continuationToken: null },
    ]);
    expect(new URL(mockFetch.mock.calls[2]![0]).searchParams.get("continuationToken")).toBe("last");
  });

  it.each([
    ["_apis/example", "--raw", "--fields=id"],
    ["_apis/example", "--raw", "--fields="],
    ["_apis/example", "--raw", "--fields=,"],
    ["HEAD", "_apis/example", "--fields=id"],
    ["HEAD", "_apis/example", "--fields="],
    ["HEAD", "_apis/example", "--fields=,"],
  ])("rejects --fields in %s %s %s before contacting Azure DevOps", async (...argv) => {
    await expect(apiCommand(argv)).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "--fields requires a JSON response" });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    { argv: ["HEAD", "_apis/projects", "--fields=id"], context: "HEAD without an organization" },
    { argv: ["_apis/projects", "--raw", "--fields="], context: "raw output without an organization" },
    {
      argv: ["https://dev.azure.com/acme/_apis/projects", "--method", "head", "--profile", "missing", "--fields=,"],
      context: "a full URL with an unknown profile",
    },
    {
      argv: ["POST", "_apis/projects", "--org", "acme", "--raw", "--fields=id", "--body", "{}"],
      context: "a POST with writes disabled",
    },
  ])("rejects incompatible --fields for $context", async ({ argv }) => {
    vi.stubEnv("ADO_AXI_CONFIG", join(dir, "missing.json"));
    vi.stubEnv("ADO_AXI_ORG", undefined);
    vi.stubEnv("ADO_AXI_WRITES", "0");
    await expect(apiCommand(argv)).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "--fields requires a JSON response" });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([[], ["--fields=,"]].map((flags) => ({ flags })))("preserves a bare array without selected fields $flags", async ({ flags }) => {
    const payload = [environments.value[0], null, 7];
    mockFetch.mockResolvedValue(new Response(JSON.stringify(payload)));
    const result = await apiCommand(["_apis/distributedtask/environments", ...flags]);
    expect(result.response).toEqual(payload);
  });

  it.each([
    ["_apis/distributedtask/environments"],
    ["https://dev.azure.com/acme/_apis/distributedtask/environments", "--profile", "missing"],
  ])("reports an invalid --body before resolving a profile for %s", async (...target) => {
    vi.stubEnv("ADO_AXI_CONFIG", join(dir, "missing.json"));
    vi.stubEnv("ADO_AXI_ORG", undefined);
    await expect(apiCommand(["POST", ...target, "--body", "notjson"])).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "--body is not valid JSON at position 1 (line 1 column 2): unexpected 'o'",
    });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["[", 20000],
    ['{"a":', 100000],
    ['[{"a":', 120000],
  ])("locates the unexpected end in deeply nested JSON starting with %s", async (opening, position) => {
    await expect(apiCommand(["POST", "_apis/example", "--body", opening.repeat(20_000)])).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: `--body is not valid JSON at position ${position} (line 1 column ${position + 1}): unexpected end of input`,
    });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["notjson", "--body is not valid JSON at position 1 (line 1 column 2): unexpected 'o'"],
    ["{query:SELECT}", "--body is not valid JSON at position 1 (line 1 column 2): unexpected 'q'"],
    ['{"a":1,}', "--body is not valid JSON at position 7 (line 1 column 8): unexpected '}'"],
    ['{\n"a": 1,\n}', "--body is not valid JSON at position 10 (line 3 column 1): unexpected '}'"],
    ['{"a":1,\r}', "--body is not valid JSON at position 8 (line 2 column 1): unexpected '}'"],
    ['{"a":1,\r\n}', "--body is not valid JSON at position 9 (line 2 column 1): unexpected '}'"],
    ['{"a":1,\r\n', "--body is not valid JSON at position 9 (line 2 column 1): unexpected end of input"],
    ['[{"a":[]},]', "--body is not valid JSON at position 10 (line 1 column 11): unexpected ']'"],
    ['{"a":', "--body is not valid JSON at position 5 (line 1 column 6): unexpected end of input"],
    ['{"a":1}x', "--body is not valid JSON at position 7 (line 1 column 8): unexpected 'x'"],
  ])("names the invalid JSON body %j and its position before contacting Azure DevOps", async (body, error) => {
    await expect(apiCommand(["POST", "_apis/distributedtask/environments", "--body", body]))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR", message: error });
    expect(mockCredential).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
