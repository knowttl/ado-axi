import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { expect, it } from "vitest";
import { COMMAND_HELP } from "../src/help.js";

function run(fixture: string, ...argv: string[]) {
  return spawnSync(process.execPath, [
    "--import", createRequire(import.meta.url).resolve("tsx"),
    "--import", fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)),
    fileURLToPath(new URL("../src/bin/ado-axi.ts", import.meta.url)),
    ...argv,
  ], { encoding: "utf8", timeout: 10_000, input: "",
    env: { ...process.env, ADO_AXI_ORG: "acme", ADO_AXI_PROJECT: "Platform", ADO_AXI_PAT: "synthetic-pat",
      ADO_AXI_CONFIG: fileURLToPath(new URL("./fixtures/repo-admin-config.json", import.meta.url)), ADO_AXI_WRITES: "1" } });
}

it("applies --fields to api output (issue #23)", () => {
  const result = run("api-config-fetch.ts", "api", "_apis/distributedtask/environments", "--fields", "method", "--limit", "5");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(decode(result.stdout)).toEqual({
    request: { method: "GET", url: expect.stringContaining("_apis/distributedtask/environments") },
    response: { method: "GET" },
  });
});

it("reports an invalid JSON body with its position without a network request (issue #23)", () => {
  const result = run("no-network.ts", "api", "_apis/distributedtask/environments", "--method", "POST", "--body", "notjson");
  expect(result.status, result.stdout + result.stderr).toBe(2);
  expect(decode(result.stdout)).toMatchObject({
    error: "--body is not valid JSON at position 1 (line 1 column 2): unexpected 'o'",
    code: "VALIDATION_ERROR",
  });
});

it("shows api help for a method and path with --help (issue #23)", () => {
  const result = run("no-network.ts", "api", "POST", "_apis/distributedtask/environments", "--help");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain(COMMAND_HELP.api);
});
