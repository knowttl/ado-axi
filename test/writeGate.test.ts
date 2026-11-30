import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";

const context = ["--org", "synthetic-org", "--project", "SyntheticProject"];
const mutations = [
  ["work-item", "create"],
  ["work-item", "update", "42"],
  ["work-item", "delete", "42", "--if-rev", "7"],
  ["work-item", "delete", "42", "--if-rev", "7", "--destroy", "--confirm-destroy"],
  ["work-item", "comment", "42"],
  ["work-item", "attach", "42", "--file", "synthetic-attachment.txt"],
  ["work-item", "link", "add", "42"],
  ["work-item", "link", "remove", "42", "--index", "1", "--if-rev", "7"],
  ["work-item", "links", "remove", "42"],
  ["wi", "update", "42"],
  ["workitem", "delete", "42"],
  ["work-items", "create"],
  ["pr", "create"], ["pr", "update", "42"], ["pr", "complete", "42"],
  ["pr", "abandon", "42"], ["pr", "approve", "42"], ["pr", "vote", "42"],
  ["pr", "comment", "42"], ["pr", "reviewer", "add", "42"], ["pr", "reviewer", "remove", "42"],
  ["pr", "thread", "resolve", "42"], ["pr", "thread", "reopen", "42"], ["pr", "thread", "reply", "42"],
  ["prs", "update", "42"], ["pipeline", "run"], ["pipelines", "run"],
  ["pipeline", "create"], ["pipeline", "update", "42"], ["pipeline", "delete", "42"],
  ["pipelines", "delete", "42"], ["pipeline", "build", "cancel", "42"],
  ["pipeline", "build", "tag", "add", "42"], ["pipeline", "build", "tag", "remove", "42"],
  ["pipeline", "runs", "tag", "add", "42"], ["pipeline", "runs", "tag", "remove", "42"],
  ["pipeline", "folder", "create"], ["pipeline", "folder", "delete"],
  ["pipeline", "release", "create"], ["pipelines", "release", "create", "--definition", "4"],
  ["repo", "create"], ["repo", "update", "--repo", "Repo"], ["repo", "delete", "--repo", "Repo"], ["repo", "import", "--repo", "Repo"],
  ["repo", "policy", "create"], ["repo", "policy", "update", "7"], ["repo", "policy", "delete", "7"],
  ["repos", "create"], ["repos", "update"], ["repos", "delete"], ["repos", "import"],
  ["repos", "policy", "create"], ["repos", "policy", "update", "7"], ["repos", "policy", "delete", "7"],
  ["wiki", "page", "create", "--file", "/absent.md"], ["wiki", "page", "update"],
  ["ref", "create"], ["ref", "delete"], ["refs", "delete"],
  ["config", "init"], ["config", "add"],
];
const inputFile = fileURLToPath(new URL("./fixtures/repo-admin-config.json", import.meta.url));
const missingInput = fileURLToPath(new URL("./fixtures/absent-input.bin", import.meta.url));
const apiUrl = "https://dev.azure.com/synthetic-org/SyntheticProject/_apis/example?api-version=7.1";
const apiWrites = [
  { argv: ["api", "POST", "_apis/example", "--body", "{}"], method: "POST", bodyHex: "7b7d" },
  { argv: ["api", "PATCH", "_apis/example", "--body", "{}"], method: "PATCH", bodyHex: "7b7d" },
  { argv: ["api", "PUT", "_apis/example", "--body", "{}"], method: "PUT", bodyHex: "7b7d" },
  { argv: ["api", "DELETE", "_apis/example"], method: "DELETE", bodyHex: null },
  { argv: ["api", "_apis/example", "--method", "patch", "--body", "{}"], method: "PATCH", bodyHex: "7b7d" },
  { argv: ["api", "_apis/example", "--body", "{}"], method: "POST", bodyHex: "7b7d" },
  { argv: ["api", "_apis/example", "--input", inputFile], method: "POST", bodyHex: readFileSync(inputFile).toString("hex") },
];

function cli(argv: string[], options: {
  writes?: string;
  input?: string | Buffer;
  readOnly?: string;
  includeContext?: boolean;
  recordRequest?: boolean;
} = {}) {
  const { writes, input = "", readOnly, includeContext = true, recordRequest = false } = options;
  const env = {
    ...process.env, ADO_AXI_WRITES: writes, ADO_AXI_READ_ONLY: readOnly, ADO_AXI_PAT: "synthetic-placeholder",
    ADO_SYNTHETIC_ORG_PAT: undefined, ADO_AXI_ORG: undefined,
    ADO_AXI_CONFIG: fileURLToPath(new URL("./fixtures/absent-config.json", import.meta.url)),
  };
  const fixture = recordRequest ? "record-request.ts" : "no-network.ts";
  const args = [
    "--import", "tsx", "--import", fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)),
    fileURLToPath(new URL("../src/bin/ado-axi.ts", import.meta.url)), ...argv, ...(includeContext ? context : []),
  ];
  return { args, env, input };
}

function run(argv: string[], options?: Parameters<typeof cli>[1]) {
  const { args, env, input } = cli(argv, options);
  return spawnSync(process.execPath, args, { encoding: "utf8", timeout: 10_000, env, input });
}

describe("CLI write enablement", () => {
  it.each(mutations)("refuses disabled mutation %j before any request", (...argv) => {
    const result = run(argv);
    expect(result.status).toBe(1);
    expect(decode(result.stdout)).toEqual({
      error: "writes are disabled", code: "WRITES_DISABLED",
      help: ["Set ADO_AXI_WRITES=1 to enable write commands"],
    });
    expect(result.stderr).toBe("");
  });

  it.each(["", "0", "true", "01"])("requires the exact enablement value instead of %j", (value) => {
    expect(decode(run(["wi", "delete", "42", "--if-rev", "7"], { writes: value }).stdout))
      .toMatchObject({ code: "WRITES_DISABLED" });
  });

  it.each(apiWrites)("sends $argv without write enablement", ({ argv, method, bodyHex }) => {
    const result = run(argv, { recordRequest: true });
    expect(result.status).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ response: { method, url: apiUrl, bodyHex } });
  });

  it("lets implicit POST from piped stdin through without enablement", () => {
    const input = Buffer.from([0, 127, 128, 255, 10]);
    const result = run(["api", "_apis/example"], { input, recordRequest: true });
    expect(result.status).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ response: { method: "POST", url: apiUrl, bodyHex: "007f80ff0a" } });
  });

  it.each(["", "0", "false"])("sends raw writes when ADO_AXI_READ_ONLY is %j", (readOnly) => {
    const result = run(["api", "DELETE", "_apis/example"], { readOnly, recordRequest: true });
    expect(result.status).toBe(0);
    expect(decode(result.stdout)).toMatchObject({ response: { method: "DELETE", url: apiUrl, bodyHex: null } });
  });
});

describe("CLI validation with stdin held open", () => {
  it.each([
    {
      argv: ["api", "_apis/example", "--raw", "--fields=id"],
      error: { code: "VALIDATION_ERROR", error: "--fields requires a JSON response" },
    },
    {
      argv: ["api", "_apis/example"],
      options: { includeContext: false, readOnly: "1" },
      error: { code: "AUTH_REQUIRED", error: "no Azure DevOps organization configured" },
    },
    {
      argv: ["api", apiUrl, "--api-version", "6.0"],
      error: { code: "VALIDATION_ERROR", error: "--api-version conflicts with 'api-version' in the API URL" },
    },
    {
      argv: ["api", "_apis/example", "--limit", "invalid"],
      error: { code: "VALIDATION_ERROR", error: "flag --limit expects a number, got 'invalid'" },
    },
    {
      argv: ["api", "POST", "_apis/example"],
      options: { readOnly: "1" },
      error: { code: "READ_ONLY", error: "writes are refused in read-only mode" },
    },
  ])("rejects $argv before EOF", async ({ argv, options, error }) => {
    const { args, env } = cli(argv, options);
    const child = spawn(process.execPath, args, { env, timeout: 4_000 });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    const [status, signal] = await once(child, "close");
    expect(signal).toBeNull();
    expect(status).not.toBe(0);
    expect(decode(stdout)).toMatchObject(error);
  });
});

describe("CLI read-only mode", () => {
  const refusal = {
    error: "writes are refused in read-only mode", code: "READ_ONLY",
    help: ["Unset ADO_AXI_READ_ONLY to allow writes"],
  };

  it.each([...mutations, ...apiWrites.map(({ argv }) => argv)])("refuses %j before any request even with writes enabled", (...argv) => {
    const result = run(argv, { writes: "1", readOnly: "1" });
    expect(result.status).toBe(1);
    expect(decode(result.stdout)).toEqual(refusal);
    expect(result.stderr).toBe("");
  });

  it.each([
    ["api", "POST", "_apis/example"],
    ["api", "_apis/example", "--method", "post"],
    ["api", "_apis/example", "--body", "{}"],
  ])("refuses %j without configured organization", (...argv) => {
    const result = run(argv, { readOnly: "1", includeContext: false });
    expect(result.status).toBe(1);
    expect(decode(result.stdout)).toEqual(refusal);
  });

  it.each([
    ["api", "POST", "_apis/example", "--input", missingInput],
    ["api", "_apis/example", "--input", missingInput],
  ])("refuses %j before reading a missing input file", (...argv) => {
    const result = run(argv, { readOnly: "1" });
    expect(result.status).toBe(1);
    expect(decode(result.stdout)).toEqual(refusal);
  });

  it.each(["1", "true", "TRUE"])("refuses implicit POST from piped stdin when set to %j", (readOnly) => {
    const result = run(["api", "_apis/example"], { input: "{}", readOnly });
    expect(result.status).toBe(1);
    expect(decode(result.stdout)).toEqual(refusal);
  });

  it.each([
    { argv: ["api", "_apis/example"], method: "GET" },
    { argv: ["api", "GET", "_apis/example"], method: "GET" },
    { argv: ["api", "HEAD", "_apis/example"], method: "HEAD" },
    { argv: ["api", "_apis/example", "--method", "OPTIONS"], method: "OPTIONS" },
  ])("sends read-only $argv to fetch", ({ argv, method }) => {
    const result = run(argv, { readOnly: "1", recordRequest: true });
    expect(result.status).toBe(0);
    expect(decode(result.stdout)).toMatchObject(method === "HEAD"
      ? { request: { url: apiUrl }, headers: { "x-request-method": "HEAD" } }
      : { response: { method, url: apiUrl, bodyHex: null } });
  });

  it("rejects an unrecognised value before any request", () => {
    const result = run(["api", "POST", "_apis/example"], { readOnly: "yes" });
    expect(result.status).toBe(1);
    expect(decode(result.stdout)).toMatchObject({ code: "CONFIG_INVALID" });
  });

  it.each(["", "0", "false"])("keeps dedicated writes gated when set to %j", (readOnly) => {
    expect(decode(run(["wi", "delete", "42", "--if-rev", "7"], { readOnly }).stdout))
      .toMatchObject({ code: "WRITES_DISABLED" });
  });

  it.each(["work-item", "pr", "pipeline", "repo", "ref", "wiki", "config", "api"])("keeps %s help available", (command) => {
    const result = run([command, "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ADO_AXI_WRITES=1");
  });
});
