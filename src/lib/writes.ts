import { AxiError } from "axi-sdk-js";
import { parseArgs } from "./args.js";

export function assertWritesEnabled(write: boolean): void {
  assertNotReadOnly(write);
  if (write && process.env.ADO_AXI_WRITES !== "1") {
    throw new AxiError("writes are disabled", "WRITES_DISABLED", [
      "Set ADO_AXI_WRITES=1 to enable write commands",
    ]);
  }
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
    case "config":
      return action === "init" || action === "add";
    default:
      return false;
  }
}
