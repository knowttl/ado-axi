import { createHash } from "node:crypto";

globalThis.fetch = async (input, options) => new Response(JSON.stringify({
  url: String(input),
  method: options!.method,
  credentialDigest: createHash("sha256").update(new Headers(options!.headers).get("authorization") ?? "").digest("hex"),
}), { status: 200, headers: { "content-type": "application/json" } });
