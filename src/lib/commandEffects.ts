import { isWriteCommand } from "./writes.js";

export type CommandEffect = "read" | "write" | "local" | "dynamic";
export interface CommandEffectRow {
  command: string;
  effect: CommandEffect;
  note?: string;
}

export const COMMAND_LEAVES = [
  "home",
  "work-item list",
  "work-item get",
  "work-item create",
  "work-item update",
  "work-item delete",
  "work-item comment",
  "work-item attach",
  "work-item attachment get",
  "work-item link list",
  "work-item link types",
  "work-item link add",
  "work-item link remove",
  "query run",
  "area list",
  "iteration list",
  "pr list",
  "pr get",
  "pr comments",
  "pr checks",
  "pr diff",
  "pr create",
  "pr update",
  "pr complete",
  "pr abandon",
  "pr approve",
  "pr vote",
  "pr comment",
  "pr reviewer list",
  "pr reviewer add",
  "pr reviewer remove",
  "pr thread list",
  "pr thread resolve",
  "pr thread reopen",
  "pr thread reply",
  "pipeline list",
  "pipeline show",
  "pipeline create",
  "pipeline update",
  "pipeline delete",
  "pipeline runs",
  "pipeline runs tag add",
  "pipeline runs tag remove",
  "pipeline runs artifact list",
  "pipeline runs artifact download",
  "pipeline run",
  "pipeline logs",
  "pipeline timeline",
  "pipeline watch",
  "pipeline build tag add",
  "pipeline build tag remove",
  "pipeline build cancel",
  "pipeline folder list",
  "pipeline folder create",
  "pipeline folder delete",
  "pipeline release list",
  "pipeline release show",
  "pipeline release create",
  "pipeline variable list",
  "pipeline variable-group list",
  "pipeline variable-group show",
  "pipeline agent list",
  "pipeline agent show",
  "pipeline pool list",
  "pipeline pool show",
  "pipeline queue list",
  "pipeline queue show",
  "test results",
  "repo list",
  "repo show",
  "repo branches",
  "repo file",
  "repo create",
  "repo update",
  "repo delete",
  "repo import",
  "repo policy list",
  "repo policy show",
  "repo policy create",
  "repo policy update",
  "repo policy delete",
  "ref list",
  "ref create",
  "ref delete",
  "wiki list",
  "wiki page get",
  "wiki page create",
  "wiki page update",
  "project list",
  "project show",
  "security group list",
  "security group show",
  "security membership list",
  "security permission list",
  "security permission show",
  "service-endpoint list",
  "service-endpoint show",
  "variable-group list",
  "variable-group show",
  "agent list",
  "agent show",
  "pool list",
  "pool show",
  "queue list",
  "queue show",
  "user list",
  "user show",
  "team list",
  "team member list",
  "api",
  "doctor",
  "config list",
  "config show",
  "config init",
  "config add",
  "config path",
] as const;

export const LOCAL_COMMANDS: Readonly<Record<string, string>> = {
  "config list": "reads the local profile file",
  "config show": "reads the local profile file",
  "config path": "prints the local profile file path",
  "config init": "writes the local profile file and sends nothing to Azure DevOps. ADO_AXI_READ_ONLY refuses it, and ADO_AXI_WRITES gates it only in hosted runs",
  "config add": "writes the local profile file and sends nothing to Azure DevOps. ADO_AXI_READ_ONLY refuses it, and ADO_AXI_WRITES gates it only in hosted runs",
};
export const LOCAL_FILE_WRITES: Readonly<Record<string, string>> = {
  "work-item attachment get": "with --out, saves the attachment to a local file; changes nothing in Azure DevOps",
  "pipeline runs artifact download": "saves the artifact to a local file; changes nothing in Azure DevOps",
};
const DYNAMIC: Readonly<Record<string, string>> = {
  api: "resolved per call: GET and HEAD are reads, and every other method is a write. ADO_AXI_READ_ONLY refuses writes, and ADO_AXI_WRITES=0 or false refuses them outside hosted runs",
};
const NOTES: Readonly<Record<string, string>> = {
  home: "reads the dashboard",
  doctor: "checks authentication for every profile",
};

export function commandEffect(leaf: string): CommandEffectRow {
  const local = LOCAL_COMMANDS[leaf];
  if (local !== undefined) return { command: leaf, effect: "local", note: local };
  const dynamic = DYNAMIC[leaf];
  if (dynamic !== undefined) return { command: leaf, effect: "dynamic", note: dynamic };
  const fileWrite = LOCAL_FILE_WRITES[leaf];
  if (fileWrite !== undefined) return { command: leaf, effect: "write", note: fileWrite };
  const [command, ...rest] = leaf.split(" ");
  const write = isWriteCommand(command!, rest);
  const note = NOTES[leaf];
  return { command: leaf, effect: write ? "write" : "read", ...(note ? { note } : {}) };
}

/** Raw api methods with their effect. Any method not listed is a write. */
export const RAW_METHODS: Readonly<Record<string, "read" | "write">> = {
  GET: "read",
  HEAD: "read",
  POST: "write",
  PUT: "write",
  PATCH: "write",
  DELETE: "write",
  OPTIONS: "write",
};

export function commandEffectsDocument(): Record<string, unknown> {
  return {
    generatedBy: "pnpm run effects",
    tool: "ado-axi",
    effects: {
      read: "reads Azure DevOps data and changes nothing",
      write: "changes Azure DevOps or saves a local file",
      local: "touches only the local profile file and sends nothing to Azure DevOps",
      dynamic: "read or write depending on the call; the note says how",
    },
    unknown: "write",
    rawMethods: RAW_METHODS,
    commands: COMMAND_LEAVES.map(commandEffect),
  };
}
