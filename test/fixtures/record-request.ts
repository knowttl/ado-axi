globalThis.fetch = async (input, options) => {
  const bodyHex = options?.body == null
    ? null
    : Buffer.from(await new Response(options.body).arrayBuffer()).toString("hex");
  return Response.json({ method: options?.method, url: String(input), bodyHex }, {
    headers: { "x-request-method": options?.method ?? "" },
  });
};
