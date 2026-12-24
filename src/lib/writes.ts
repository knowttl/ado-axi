import { AxiError } from "axi-sdk-js";
import { parseArgs } from "./args.js";

/** Artium sets ADO_AXI_HOSTED=1 so hosted runs keep the earlier default-off write rule. */
export function hosted(): boolean {
  const value = process.env.ADO_AXI_HOSTED;
  return value !== undefined && !/^(|0|false)$/i.test(value);
}

/**
 * Dedicated writes follow the account's permissions unless a setting restricts them.
 * Outside hosted runs ADO_AXI_WRITES accepts 1, true, 0 or false. A hosted run keeps the earlier rule that only 1 allows.
 */
export function assertWritesEnabled(write: boolean): void {
  assertNotReadOnly(write);
  if (!write) return;
  const value = process.env.ADO_AXI_WRITES;
  if (hosted()) {
    if (value !== "1") throw writesDisabled(value);
    return;
  }
  if (!writesSetting(value)) throw writesDisabled(value);
}

/** Raw api writes obey the same setting, except in hosted runs where the passthrough was never gated by it. */
export function assertRawWriteAllowed(write: boolean): void {
  assertNotReadOnly(write);
  if (!write || hosted()) return;
  const value = process.env.ADO_AXI_WRITES;
  if (!writesSetting(value)) throw writesDisabled(value);
}

function writesSetting(value: string | undefined): boolean {
  if (value === undefined || /^(1|true)$/i.test(value)) return true;
  if (/^(0|false)$/i.test(value)) return false;
  throw new AxiError("ADO_AXI_WRITES must be 1, true, 0 or false", "CONFIG_INVALID", [
    "Unset ADO_AXI_WRITES or set it to 1, true, 0 or false",
  ]);
}

function writesDisabled(value: string | undefined): AxiError {
  return new AxiError("writes are disabled", "WRITES_DISABLED", [
    value === undefined || hosted()
      ? "Set ADO_AXI_WRITES=1 to enable write commands"
      : "Unset ADO_AXI_WRITES, or set it to 1 or true, to allow writes",
  ]);
}

export function assertNotReadOnly(write: boolean): void {
  if (!write) return;
  const value = process.env.ADO_AXI_READ_ONLY;
  if (value === undefined || /^(|0|false)$/i.test(value)) return;
  if (!/^(1|true)$/i.test(value)) {
    throw new AxiError("ADO_AXI_READ_ONLY must be 1, true, 0 or false", "CONFIG_INVALID", [
      "Unset ADO_AXI_READ_ONLY or set it to 1, true, 0 or false",
    ]);
  }
  throw new AxiError("writes are refused in read-only mode", "READ_ONLY", [
    "Unset ADO_AXI_READ_ONLY to allow writes",
  ]);
}

/** Raw api reads are GET and HEAD only, so OPTIONS and any other method count as writes, except OPTIONS in hosted runs as before. */
export function isRawWriteMethod(method: string): boolean {
  return !["GET", "HEAD", ...(hosted() ? ["OPTIONS"] : [])].includes(method.toUpperCase());
}

/**
 * config init and config add change only the local profile file.
 * ADO_AXI_READ_ONLY still refuses them, and ADO_AXI_WRITES gates them only in hosted runs, as before.
 */
export function assertCommandAllowed(command: string, argv: string[]): void {
  const [action] = parseArgs(argv).positionals;
  if (command === "config" && (action === "init" || action === "add")) {
    if (hosted()) assertWritesEnabled(true);
    else assertNotReadOnly(true);
    return;
  }
  assertWritesEnabled(isWriteCommand(command, argv));
}

export function isWriteCommand(command: string, argv: string[]): boolean {
  const [action, operation] = parseArgs(argv).positionals;
  switch (command) {
    case "work-item":
      return ["create", "update", "delete", "comment", "attach"].includes(action ?? "")
        || (["link", "links"].includes(action ?? "") && ["add", "remove"].includes(operation ?? ""));
    case "pr":
      return ["create", "update", "complete", "abandon", "approve", "vote", "comment"].includes(action ?? "")
        || (action === "reviewer" && ["add", "remove"].includes(operation ?? ""))
        || (action === "thread" && ["resolve", "reopen", "reply"].includes(operation ?? ""));
    case "pipeline":
      return ["run", "create", "update", "delete"].includes(action ?? "")
        || (action === "build" && ["tag", "cancel"].includes(operation ?? ""))
        || (action === "runs" && operation === "tag")
        || (action === "release" && operation === "create")
        || (action === "folder" && ["create", "delete"].includes(operation ?? ""));
    case "ref":
      return action === "create" || action === "delete";
    case "repo":
      return ["create", "update", "delete", "import"].includes(action ?? "")
        || (action === "policy" && ["create", "update", "delete"].includes(operation ?? ""));
    case "wiki":
      return action === "page" && ["create", "update"].includes(operation ?? "");
    default:
      return false;
  }
}
