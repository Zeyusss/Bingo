// A local stand-in for the Stripe API, for the end-to-end refund.
//
// A refund cannot be exercised against the real API without moving money, so the
// services are pointed here (STRIPE_API_HOST/PORT/PROTOCOL) and the refund runs
// through the same code the live one does: the intent is read, the refund is
// created with the order's share and the idempotency key, and the answer is what
// settles the order. What this proves is the service's own behaviour - the
// amount, the metadata, the idempotency key, and what the order looks like after
// - not that Stripe accepts it. No real provider is called.
import http from "http";

export const startStripeStub = async (port = 12111) => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stub");
      const params = Object.fromEntries(new URLSearchParams(raw));
      calls.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        params,
        idempotencyKey: req.headers["idempotency-key"] ?? null,
      });
      const send = (body) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const intentMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && intentMatch) {
        return send({
          id: intentMatch[1],
          object: "payment_intent",
          status: "succeeded",
          // No destination transfer and no application fee, so the refund carries
          // neither reverse_transfer nor refund_application_fee: Stripe rejects
          // both on an intent that did not move money to a seller.
          transfer_data: null,
          application_fee_amount: null,
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/refunds") {
        return send({
          id: `re_stub_${calls.length}`,
          object: "refund",
          status: "succeeded",
          amount: Number(params.amount ?? 0),
          currency: "egp",
          payment_intent: params.payment_intent ?? null,
          metadata: { orderId: params["metadata[orderId]"] ?? null },
        });
      }
      if (req.method === "GET" && url.pathname === "/v1/refunds") {
        return send({ object: "list", data: [], has_more: false, url: "/v1/refunds" });
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { type: "invalid_request_error", message: `stripe stub: no route for ${req.method} ${url.pathname}` },
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    port,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};
