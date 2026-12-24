#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encode } from "@toon-format/toon";
import { AxiError, runAxiCli } from "axi-sdk-js";
import { normalizeArgv } from "../lib/argv.js";
import { present, presentLocal, redactOwnText, resetSecretState } from "../lib/secrets.js";
import { assertCommandAllowed } from "../lib/writes.js";
import { COMMAND_HELP, DESCRIPTION, TOP_LEVEL_HELP } from "../help.js";

const USAGE_CODES = new Set([
  "VALIDATION_ERROR",
  "UNKNOWN_FLAG",
  "AUTH_REQUIRED",
  "NOT_FOUND",
  "FORBIDDEN",
]);

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "../../package.json"), "utf8")) as {
      version?: string;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function formatError(error: unknown): { output: string; exitCode: number } {
  if (error instanceof AxiError) {
    const out: Record<string, unknown> = { error: error.message, code: error.code };
    if (error.code === "ATTACHMENT_UNLINKED" && "attachment" in error) out.attachment = error.attachment;
    if (error.suggestions.length > 0) out.help = error.suggestions;
    return { output: `${encode(present(out, true))}\n`, exitCode: USAGE_CODES.has(error.code) ? 2 : 1 };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { output: `${encode({ error: redactOwnText(message), code: "UNKNOWN" })}\n`, exitCode: 1 };
}

const aliases: Record<string, string> = {
  wi: "work-item",
  workitem: "work-item",
  "work-items": "work-item",
  pipelines: "pipeline",
  repos: "repo",
  refs: "ref",
  projects: "project",
  prs: "pr",
  tests: "test",
};

function leadingFlagError(flag: string): string {
  return `${encode({
    error: `\`${flag}\` must come after the command`,
    code: "VALIDATION_ERROR",
    help: [
      `Run \`ado-axi <command> [args] ${flag} <value>\``,
      "Selector flags (--profile, --org, --project, --config) may also come first",
      "Run `ado-axi --help` for the full command surface",
    ],
  })}\n`;
}

function unknownCommand(command: string): string {
  return `${encode({
    error: `unknown command \`${command}\``,
    code: "VALIDATION_ERROR",
    help: [
      "Commands: work-item | query | area | iteration | pr | pipeline | test | repo | ref | wiki | project | security | service-endpoint | variable-group | agent | pool | queue | user | team | api | doctor | config",
      "Run `ado-axi --help` for the full command surface",
      "Run `ado-axi` with no arguments for the dashboard",
    ],
  })}\n`;
}

async function apiHandler(args: string[]) {
  return (await import("../commands/api.js")).apiCommand(args);
}

async function configHandler(args: string[]) {
  return (await import("../commands/config.js")).configCommand(args);
}

async function doctorHandler(args: string[]) {
  return (await import("../commands/doctor.js")).doctorCommand(args);
}

async function homeHandler(args: string[]) {
  return (await import("../commands/home.js")).homeCommand(args);
}

async function pipelineHandler(args: string[]) {
  return (await import("../commands/pipeline.js")).pipelineCommand(args);
}

async function prHandler(args: string[]) {
  return (await import("../commands/pr.js")).prCommand(args);
}

async function projectHandler(args: string[]) {
  return (await import("../commands/repo.js")).projectCommand(args);
}

async function repoHandler(args: string[]) {
  return (await import("../commands/repo.js")).repoCommand(args);
}

async function wikiHandler(args: string[]) {
  return (await import("../commands/wiki.js")).wikiCommand(args);
}

async function testHandler(args: string[]) {
  return (await import("../commands/test.js")).testCommand(args);
}

async function refHandler(args: string[]) {
  return (await import("../commands/ref.js")).refCommand(args);
}

async function workItemHandler(args: string[]) {
  return (await import("../commands/workItem.js")).workItemCommand(args);
}

async function queryHandler(args: string[]) {
  return (await import("../commands/query.js")).queryCommand(args);
}

async function areaHandler(args: string[]) {
  return (await import("../commands/classification.js")).classificationCommand("area", args);
}

async function iterationHandler(args: string[]) {
  return (await import("../commands/classification.js")).classificationCommand("iteration", args);
}

async function securityHandler(args: string[]) {
  return (await import("../commands/security.js")).securityCommand(args);
}

async function serviceEndpointHandler(args: string[]) {
  return (await import("../commands/serviceEndpoint.js")).serviceEndpointCommand(args);
}

async function variableGroupHandler(args: string[]) {
  return (await import("../commands/variableGroup.js")).variableGroupCommand(args);
}

async function agentHandler(args: string[]) {
  return (await import("../commands/agent.js")).agentCommand(args);
}

async function poolHandler(args: string[]) {
  return (await import("../commands/pool.js")).poolCommand(args);
}

async function queueHandler(args: string[]) {
  return (await import("../commands/queue.js")).queueCommand(args);
}

async function userHandler(args: string[]) {
  return (await import("../commands/user.js")).userCommand(args);
}

async function teamHandler(args: string[]) {
  return (await import("../commands/team.js")).teamCommand(args);
}

const normalized = normalizeArgv(process.argv.slice(2));
const first = normalized[0];
if (
  first !== undefined &&
  first.startsWith("-") &&
  !/^(--help|-v|--version)$/.test(first)
) {
  process.stdout.write(leadingFlagError(first));
  process.exit(2);
}

await runAxiCli({
  description: DESCRIPTION,
  version: readVersion(),
  argv: normalized,
  topLevelHelp: TOP_LEVEL_HELP,
  getCommandHelp: (command) => COMMAND_HELP[aliases[command] ?? command] ?? null,
  renderUnknownCommand: unknownCommand,
  formatError,
  home: async (args: string[]) => {
    resetSecretState();
    return present(await homeHandler(args)) as Awaited<ReturnType<typeof homeHandler>>;
  },
  commands: Object.fromEntries(Object.entries({
    security: securityHandler,
    "service-endpoint": serviceEndpointHandler,
    "variable-group": variableGroupHandler,
    agent: agentHandler,
    pool: poolHandler,
    queue: queueHandler,
    user: userHandler,
    team: teamHandler,
    home: homeHandler,
    "work-item": workItemHandler,
    wi: workItemHandler,
    workitem: workItemHandler,
    "work-items": workItemHandler,
    query: queryHandler,
    area: areaHandler,
    iteration: iterationHandler,
    pr: prHandler,
    prs: prHandler,
    pipeline: pipelineHandler,
    pipelines: pipelineHandler,
    test: testHandler,
    tests: testHandler,
    repo: repoHandler,
    repos: repoHandler,
    wiki: wikiHandler,
    ref: refHandler,
    refs: refHandler,
    project: projectHandler,
    projects: projectHandler,
    api: apiHandler,
    doctor: doctorHandler,
    config: configHandler,
  }).map(([command, handler]) => [command, async (args: string[]) => {
    resetSecretState();
    assertCommandAllowed(aliases[command] ?? command, args);
    // config reads and writes only the local profile file, so its output is no vendor output.
    const output = await handler(args);
    return (command === "config" ? presentLocal(output) : present(output)) as Awaited<ReturnType<typeof handler>>;
  }])),
});
