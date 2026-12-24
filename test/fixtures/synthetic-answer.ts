// Answers every request with SYNTHETIC_BODY and records each send on stderr, so tests can prove nothing was sent.
globalThis.fetch = async (input, options) => {
  process.stderr.write(`sent ${options?.method ?? "GET"} ${String(input)}\n`);
  return new Response(process.env.SYNTHETIC_BODY ?? "{}", {
    status: Number(process.env.SYNTHETIC_STATUS ?? 200),
    headers: { "content-type": process.env.SYNTHETIC_TYPE ?? "application/json" },
  });
};
