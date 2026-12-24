import { AxiError } from "axi-sdk-js";
import { assertKnownFlags, parseArgs } from "../lib/args.js";
import { assertAuditPositionals, auditId, auditLimit, auditList, auditOutput, auditRequest, safeAudit, type AuditRecord } from "../lib/audit.js";
import { requireProject } from "../lib/config.js";
import { profileFromArgs } from "../lib/context.js";
import { empty, HIDDEN, REDACTED, secretMode } from "../lib/secrets.js";

export async function serviceEndpointCommand(argv: string[]): Promise<AuditRecord> {
  const args = parseArgs(argv);
  const sub = args.positionals.shift() ?? "list";
  if (!["list", "show"].includes(sub)) throw new AxiError("Use service-endpoint list|show", "VALIDATION_ERROR");
  assertKnownFlags(args, sub === "show" ? ["id", "limit"] : ["limit"], `service-endpoint ${sub}`);
  const limit = auditLimit(args);
  assertAuditPositionals(args, sub === "show" ? 1 : 0);
  const profile = profileFromArgs(args);
  const project = requireProject(profile, `service-endpoint ${sub}`);
  const path = "_apis/serviceendpoint/endpoints";
  if (sub === "show") return { endpoint: endpoint(await auditRequest(profile, {
    path: `${path}/${auditId(args)}`, project,
  }), args) };
  const result = await auditList(profile, { path, project }, limit);
  return auditOutput("endpoints", { ...result, rows: result.rows.map((row) => endpoint(row, args)) }, args, ["id", "name", "type", "isReady"]);
}

/** Connection URLs/data may carry embedded credentials, so they are shown only with showSecrets on. */
function endpoint(value: AuditRecord, args: ReturnType<typeof parseArgs>): AuditRecord {
  if (secretMode() === "show") return safeAudit(value, args) as AuditRecord;
  const { authorization, data, url, ...metadata } = value;
  const mask = (field: unknown) => (empty(field) ? REDACTED : HIDDEN);
  return safeAudit({ ...metadata, authorization: mask(authorization), data: mask(data), url: mask(url) }, args) as AuditRecord;
}
