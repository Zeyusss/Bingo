// A local stand-in for the Stripe API, for the end-to-end refund paths.
//
// A refund cannot be exercised against the real API without moving money, so the
// services are pointed here (STRIPE_API_HOST/PORT/PROTOCOL) and the same code
// that talks to Stripe runs against this. What it proves is the request the
// service builds - the amount, the intent, the metadata, the idempotency key,
// and which of reverse_transfer / refund_application_fee it sends for the kind
// of intent it is refunding - and what the service does with the answer. It does
// not prove Stripe accepts any of it, and no real provider is called.
//
// One rule for anything stored on a resource here, learned by breaking it: a field
// the read computes must not be stored, and a field the read treats as an input may
// be. A stored amount_refunded wins over the figure GET /v1/charges/<id> derives from
// the refunds, so a charge created with 0 in it served "nothing refunded" however
// many refunds landed on it. A stored refunded did nothing at all - it is assigned
// after the seeded object, so the computed value always won - which is worse than
// useless, because it made a diff that set one derived figure look like it set two
// and read as harmless defaults. Storing neither is what keeps the two fields'
// treatment identical and the next reader from making the same call.
import http from "http";

const json = (res, status, body) => {
  // The status travels with the call, not only with the response: a check that
  // asks "did the handler read the provider, and did the read succeed" cannot
  // answer it from the request log alone, and a 404 the stub answered looks the
  // same as a 200 there.
  if (res.stubCall) res.stubCall.status = status;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export const startStripeStub = async (port = 12111) => {
  const calls = [];
  // What each intent looks like to the service. A real checkout creates the
  // intent with a destination and an application fee, so the default here is a
  // plain charge and a check that needs a marketplace refund says so first.
  const intents = new Map();
  // The refunds that exist on each intent, so a check can seed one and the
  // service's own recovery path can see it.
  const refundsByIntent = new Map();
  // What each charge looks like when the service asks the provider for it. The
  // webhook's charge.refunded path reads the charge back with its refunds
  // expanded, because the event payload's own list is not evidence that a refund
  // settled; without this route that read failed at the provider and every e2e
  // refund case took the unreadable branch instead of the one it was written for.
  const charges = new Map();
  // Declines are counted per intent, not globally: a check that creates a refund
  // on another intent must not steal a decline meant for this one.
  const declinesByIntent = new Map();
  // The disputes each payment intent carries. Keyed by intent because that is how
  // the question is asked: the dispute-stamp sweep reads a payment's disputes, not
  // a charge's, and one payment can cover several orders.
  const disputesByIntent = new Map();
  let refundSeq = 0;
  let intentSeq = 0;
  let disputeSeq = 0;
  let chargeSeq = 0;

  const intentFor = (id) =>
    intents.get(id) ?? { id, object: "payment_intent", status: "succeeded", transfer_data: null, application_fee_amount: null };

  /**
   * Put disputes on an intent, the way the provider reports them.
   *
   * Each entry is `{ status, amount, reason?, created? }` and gets the rest of the shape
   * a dispute carries. The statuses the sweep reads as a win are `won`, `warning_closed`
   * and `prevented`; every other status keeps blocking, which is the handler's own
   * default. An entry that carries a full object overrides any field it names.
   */
  const seedDisputes = (intentId, list = []) => {
    const rows = list.map((entry, index) => {
      disputeSeq += 1;
      return {
        object: "dispute",
        amount: Number(entry.amount ?? 0),
        currency: entry.currency ?? "egp",
        charge: `ch_stub_${intentId}`,
        created: Number(entry.created ?? Math.floor(Date.now() / 1000) + index),
        reason: entry.reason ?? "fraudulent",
        status: entry.status ?? "needs_response",
        balance_transactions: [],
        is_charge_refundable: false,
        livemode: false,
        metadata: {},
        payment_method_details: null,
        evidence: {},
        evidence_details: { due_by: null, has_evidence: false, past_due: false, submission_count: 0 },
        ...entry,
        id: entry.id ?? `dp_stub_${disputeSeq}`,
        payment_intent: intentId,
      };
    });
    disputesByIntent.set(intentId, rows);
    return rows;
  };

  /**
   * Make the next `count` refund creates on an intent decline, the way a real provider does when
   * the money is not there.
   *
   * The map is the one the refund route already reads, so a seeded decline is the same decline
   * `failNextCreates` sets in process: one counter, one place it is spent, and no second mechanism
   * to keep in step. Nothing is declined until something seeds it, which is what keeps the stub's
   * answers identical for every drive that does not ask for a failure.
   */
  const seedDeclines = (intentId, count = 1) => {
    const remaining = Math.max(0, Math.floor(Number(count) || 0));
    declinesByIntent.set(intentId, remaining);
    return remaining;
  };

  // Routes that should never answer, for the check that a slow provider cannot
  // hold a request open. Keyed "METHOD /path", counted down per hit.
  const hangs = new Map();
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://stub");
      const params = Object.fromEntries(new URLSearchParams(raw));
      const call = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        params,
        idempotencyKey: req.headers["idempotency-key"] ?? null,
      };
      calls.push(call);
      // So json() can stamp the status on the call it is answering.
      res.stubCall = call;

      const hangKey = `${req.method} ${url.pathname}`;
      const hangLeft = hangs.get(hangKey) ?? 0;
      if (hangLeft > 0) {
        hangs.set(hangKey, hangLeft - 1);
        // Deliberately no response: the socket stays open the way a provider
        // that accepts the connection and then goes quiet does.
        return;
      }

      // Checkout reads the destination account before it charges, and creates the
      // intent the buyer pays. Both are stubbed so the card path can run end to
      // end without a provider: what is checked is the intent the service builds
      // and what it does with the answer.
      const accountMatch = /^\/v1\/accounts\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && accountMatch) {
        return json(res, 200, {
          id: accountMatch[1],
          object: "account",
          charges_enabled: true,
          payouts_enabled: true,
        });
      }

      if (req.method === "POST" && url.pathname === "/v1/payment_intents") {
        intentSeq += 1;
        const id = `pi_stub_${intentSeq}`;
        const intent = {
          id,
          object: "payment_intent",
          status: "requires_payment_method",
          amount: Number(params.amount ?? 0),
          amount_received: 0,
          currency: (params.currency ?? "egp").toLowerCase(),
          client_secret: `${id}_secret_stub`,
          transfer_data: params["transfer_data[destination]"]
            ? { destination: params["transfer_data[destination]"] }
            : null,
          application_fee_amount: params.application_fee_amount
            ? Number(params.application_fee_amount)
            : null,
          metadata: {
            sessionId: params["metadata[sessionId]"] ?? null,
            userId: params["metadata[userId]"] ?? null,
          },
        };
        intents.set(id, intent);
        return json(res, 200, intent);
      }

      // A payment that succeeded leaves a charge behind, and the money paths read it:
      // the webhook expands its refunds, the admin clear reads the amount the provider
      // actually took, and a refund names the charge it reverses. Without a route that
      // creates one, an intent created over HTTP could only ever sit at
      // requires_payment_method with amount_received 0 and no latest_charge, so every
      // money cut whose surface depends on the provider answering was provable only as
      // a gate. That is the gap this closes.
      //
      // The shape is the provider's and the rules are the provider's: a charge belongs
      // to one intent, it is for that intent's amount, and a successful charge moves the
      // intent to succeeded with that amount received and itself as latest_charge. A
      // charge that does not fit its intent is refused rather than served, because a
      // charge the provider could not have produced is worse for a check than none: it
      // would let a handler read a money state the product can never be in.
      if (req.method === "POST" && url.pathname === "/v1/charges") {
        const intentId = params.payment_intent ?? null;
        if (!intentId || !intents.has(intentId)) {
          call.failed = true;
          return json(res, 400, {
            error: {
              type: "invalid_request_error",
              code: "resource_missing",
              message: `stripe stub: no payment intent ${intentId}`,
            },
          });
        }
        const intent = intents.get(intentId);
        const amount = Number(params.amount ?? intent.amount ?? 0);
        if (Number(intent.amount ?? 0) > 0 && amount !== Number(intent.amount)) {
          call.failed = true;
          return json(res, 400, {
            error: {
              type: "invalid_request_error",
              code: "amount_mismatch",
              message: `stripe stub: a charge on ${intentId} is for its own amount ${intent.amount}`,
            },
          });
        }
        const id = `ch_stub_${++chargeSeq}`;
        // No amount_refunded and no refunded here on purpose, and the two are stored or not
        // stored together because they are the same kind of field: both are computed by
        // GET /v1/charges/:id from the refunds the charge holds. amount_refunded is the one
        // that actually won - the read takes a stored figure when there is one - so a charge
        // created with 0 in it served "nothing refunded" however many refunds landed on it.
        // A stored refunded was inert, because that assignment comes after the seeded object
        // and the computed value always wins; it was noise that made the diff look like it set
        // both figures. Leaving both out keeps their treatment identical.
        const charge = {
          id,
          object: "charge",
          status: "succeeded",
          paid: true,
          amount,
          currency: intent.currency ?? "egp",
          payment_intent: intentId,
          created: Math.floor(Date.now() / 1000),
        };
        charges.set(id, charge);
        intents.set(intentId, {
          ...intent,
          status: "succeeded",
          amount_received: amount,
          latest_charge: id,
        });
        call.chargeId = id;
        return json(res, 200, charge);
      }

      const intentMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && intentMatch) {
        return json(res, 200, intentFor(intentMatch[1]));
      }

      // Checkout updates the intent it already minted when a buyer comes back to
      // the page with an unchanged amount, and cancels one when the checkout
      // fails after the intent exists. Both are calls the browser flow makes, so
      // both are answered here rather than left to the 404 below: a stub that
      // refuses the one call the flow makes fails as a mystery, which is worse
      // than a provider refusal because nothing in the run says why.
      if (req.method === "POST" && intentMatch) {
        const existing = intentFor(intentMatch[1]);
        const updated = {
          ...existing,
          ...(params.amount ? { amount: Number(params.amount) } : {}),
          metadata: {
            ...(existing.metadata ?? {}),
            ...(params["metadata[sessionId]"] ? { sessionId: params["metadata[sessionId]"] } : {}),
            ...(params["metadata[userId]"] ? { userId: params["metadata[userId]"] } : {}),
          },
        };
        intents.set(updated.id, updated);
        return json(res, 200, updated);
      }

      const intentCancelMatch = /^\/v1\/payment_intents\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && intentCancelMatch) {
        const cancelled = { ...intentFor(intentCancelMatch[1]), status: "canceled" };
        intents.set(cancelled.id, cancelled);
        return json(res, 200, cancelled);
      }

      if (req.method === "POST" && url.pathname === "/v1/refunds") {
        const declinedFor = params.payment_intent ?? null;
        if ((declinesByIntent.get(declinedFor) ?? 0) > 0) {
          declinesByIntent.set(declinedFor, declinesByIntent.get(declinedFor) - 1);
          call.failed = true;
          return json(res, 402, {
            error: { type: "card_error", code: "card_declined", message: "stripe stub: refund declined on request" },
          });
        }
        const intentId = params.payment_intent ?? null;
        const refund = {
          id: `re_stub_${++refundSeq}`,
          object: "refund",
          status: "succeeded",
          amount: Number(params.amount ?? 0),
          currency: "egp",
          payment_intent: intentId,
          metadata: { orderId: params["metadata[orderId]"] ?? null },
        };
        const list = refundsByIntent.get(intentId) ?? [];
        list.push(refund);
        refundsByIntent.set(intentId, list);
        call.refundId = refund.id;
        return json(res, 200, refund);
      }

      // The webhook reads the charge back rather than trusting the event payload:
      // `expand: ["refunds"]` is the call that makes the difference between "the
      // refunds are settled" and "this list was not expanded", so the list is
      // answered inline, the way the provider answers it, and the charge's own
      // amount_refunded/refunded figures are derived from the refunds it holds
      // unless a check seeded them explicitly.
      const chargeMatch = /^\/v1\/charges\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && chargeMatch) {
        const id = chargeMatch[1];
        const seeded = charges.get(id) ?? null;
        // A charge nobody seeded is a 404, not an invented one: a stub that answers
        // a plausible empty charge lets a check pass while the handler reads a
        // charge the run never created, which is the same silent-miss defect one
        // layer down from the missing route.
        if (!seeded) {
          call.failed = true;
          return json(res, 404, {
            error: { type: "invalid_request_error", code: "resource_missing", message: `stripe stub: no charge ${id}` },
          });
        }
        const intentId = seeded.payment_intent ?? null;
        const refunds = seeded?.refunds ?? (intentId ? refundsByIntent.get(intentId) ?? [] : []);
        const amount = Number(seeded?.amount ?? refunds.reduce((sum, r) => sum + Number(r.amount ?? 0), 0));
        const amountRefunded =
          seeded?.amount_refunded !== undefined
            ? Number(seeded.amount_refunded)
            : refunds
                .filter((r) => r.status === "succeeded" || r.status === "pending" || r.status === "requires_action")
                .reduce((sum, r) => sum + Number(r.amount ?? 0), 0);
        const charge = {
          id,
          object: "charge",
          status: "succeeded",
          paid: true,
          currency: seeded?.currency ?? "egp",
          payment_intent: intentId,
          ...seeded,
          amount,
          amount_refunded: amountRefunded,
          refunded: amount > 0 && amountRefunded >= amount,
          refunds: {
            object: "list",
            data: refunds,
            has_more: false,
            total_count: refunds.length,
            url: `/v1/charges/${id}/refunds`,
          },
        };
        call.chargeId = id;
        return json(res, 200, charge);
      }

      if (req.method === "GET" && url.pathname === "/v1/refunds") {
        const intentId = url.searchParams.get("payment_intent");
        const data = intentId ? refundsByIntent.get(intentId) ?? [] : [];
        return json(res, 200, { object: "list", data, has_more: false, url: "/v1/refunds" });
      }

      // Whether the bank took a payment back. The dispute-stamp sweep asks this once
      // per payment intent and reads two fields off each row: `id` and `status`. The
      // rest is the shape the provider answers with, so a check that reads a status is
      // reading a dispute that looks like the provider's rather than a two-field
      // invention: a dispute names the charge and the intent it belongs to, the amount
      // the bank took, a reason, a created time that orders it, and an evidence block
      // with its own due date.
      //
      // A payment with no dispute is an empty list, which is what the provider answers
      // and is not the same as a route that cannot be asked. The sweep counts an ask
      // that succeeded and found nothing differently from an ask that failed, and a
      // stub that 404s here makes every payment on the page unreadable.
      if (req.method === "GET" && url.pathname === "/v1/disputes") {
        const intentId = url.searchParams.get("payment_intent");
        const listed = intentId ? disputesByIntent.get(intentId) ?? [] : [];
        // Newest first, which is the order the provider lists in and the order the
        // sweep reads: the first dispute it does not report as won is the one stamped.
        const data = [...listed].sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0));
        return json(res, 200, { object: "list", data, has_more: false, url: "/v1/disputes" });
      }

      // The same seeding a run can do in process, over HTTP, for a check that starts
      // this stub as its own process and therefore holds no reference to the map.
      if (req.method === "POST" && url.pathname === "/__seed/disputes") {
        let body = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return json(res, 400, { error: { message: "stripe stub: seed body is not JSON" } });
        }
        const intentId = String(body.payment_intent ?? "");
        if (!intentId) return json(res, 400, { error: { message: "stripe stub: seed needs payment_intent" } });
        seedDisputes(intentId, Array.isArray(body.disputes) ? body.disputes : []);
        return json(res, 200, { seeded: disputesByIntent.get(intentId).length });
      }

      // The declines a run can seed over HTTP, for the reason the disputes route above exists: a
      // check that starts this stub as its own process holds no reference to the map. Without it no
      // drive can make a refund fail, and a refund that fails is the only route to the row state
      // that reads "not Paid and no refund recorded" - cancelling a paid card order refunds in full
      // through this stub and lands the row on the refunded arm instead.
      if (req.method === "POST" && url.pathname === "/__seed/declines") {
        let body = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return json(res, 400, { error: { message: "stripe stub: seed body is not JSON" } });
        }
        const intentId = String(body.payment_intent ?? "");
        if (!intentId) return json(res, 400, { error: { message: "stripe stub: seed needs payment_intent" } });
        // A count is a number of declines. Anything that is not one is refused rather than read as
        // zero, because a seed that quietly seeds nothing is the silence this route is here to end.
        const count = body.count === undefined ? 1 : Number(body.count);
        if (!Number.isFinite(count) || count < 0) {
          return json(res, 400, { error: { message: "stripe stub: seed count is not a number of declines" } });
        }
        return json(res, 200, { seeded: seedDeclines(intentId, count) });
      }

      // How many declines are still waiting on an intent. A dispute is read back through the
      // provider's own route because the provider has one; a decline only ever exists as the answer
      // to the next create, so the count is read back here - which is what makes "seeded one" and
      // "seeded none" two questions a check can tell apart.
      if (req.method === "GET" && url.pathname === "/__seed/declines") {
        const intentId = url.searchParams.get("payment_intent") ?? "";
        if (!intentId) return json(res, 400, { error: { message: "stripe stub: seed read needs payment_intent" } });
        return json(res, 200, { remaining: declinesByIntent.get(intentId) ?? 0 });
      }

      // What the stub has been asked for. The workflow reads this after the
      // browser run: a stub that answers a probe proves it is listening, not
      // that the services were pointed at it, and a misspelt STRIPE_API_HOST
      // starts everything happily and fails later as a 401.
      if (req.method === "GET" && url.pathname === "/__calls") {
        // The parameters come back too: a route alone cannot tell a probe from a
        // service, and the point of this log is what the services sent.
        return json(res, 200, {
          calls: calls.map((c) => ({
          method: c.method,
          path: c.path,
          // A read sends its arguments in the query and a write in the body, so both are
          // reported: a check on a GET route cannot see what was asked for otherwise.
          query: c.query,
          params: c.params,
          status: c.status ?? null,
          failed: c.failed === true,
        })),
        });
      }

      json(res, 404, {
        error: { type: "invalid_request_error", message: `stripe stub: no route for ${req.method} ${url.pathname}` },
      });
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));

  return {
    // The port the socket actually bound, not the argument: a check that asks for 0 gets whatever the
    // OS gave it, and reading the argument back would hand it a port nothing is listening on.
    port: server.address().port,
    calls,
    /** Give an intent a destination and an application fee, the way checkout does. */
    setIntent: (id, shape) => intents.set(id, { id, object: "payment_intent", status: "succeeded", ...shape }),
    /** Put disputes on an intent, for the check that reads them back. */
    setDisputes: seedDisputes,
    /** Put a refund that already exists on an intent, for the recovery path. */
    seedRefund: (intentId, refund) => {
      const list = refundsByIntent.get(intentId) ?? [];
      list.push({ id: `re_seeded_${list.length + 1}`, object: "refund", currency: "egp", payment_intent: intentId, ...refund });
      refundsByIntent.set(intentId, list);
    },
    /** Answer the next N refund creates on this intent with a decline, the way a real one can. */
    failNextCreates: seedDeclines,
    /** The same seeding over HTTP is POST /__seed/declines; this is the count a check reads back. */
    declinesLeft: (intentId) => declinesByIntent.get(intentId) ?? 0,
    /**
     * What the provider answers when the service reads a charge back. `refunds` is
     * the list the charge holds; leave it out and the charge reports the refunds
     * seeded on its intent. Everything else is spread over the defaults above, so a
     * check can state the one figure it is about.
     */
    setCharge: (id, shape = {}) => {
      charges.set(id, { id, ...shape });
      // A charge seeded in process is on an intent the same way a created one is: the
      // intent names it, so a check that seeds a charge and a handler that reads the
      // intent see one payment rather than two half-payments. Only when the caller says
      // which intent it belongs to - a seeded charge with no intent is the webhook's own
      // shape and keeps its old behaviour.
      const intentId = shape.payment_intent;
      if (intentId && intents.has(intentId)) {
        const intent = intents.get(intentId);
        // A paid charge means the intent it was paid on succeeded: serving
        // amount_received above zero on an intent still waiting for a payment method is
        // a shape the provider cannot produce, and a handler that reads both would be
        // reading a payment the product can never be in. A cancelled intent keeps its
        // status, because a charge that lands on one is a refund, not a success.
        //
        // amount_received moves only with the money. A charge seeded as failed names its
        // intent and is that intent's latest charge - the provider does record the last
        // attempt - but nothing was received, so the figure stays where it was. Setting
        // it here regardless would let a failure path read a payment that never arrived,
        // which is the one thing a payment stub must never do.
        const paid = shape.status === "succeeded" || shape.paid === true;
        intents.set(intentId, {
          ...intent,
          ...(paid && intent.status !== "canceled" ? { status: "succeeded" } : {}),
          latest_charge: id,
          ...(paid ? { amount_received: Number(shape.amount ?? intent.amount ?? 0) } : {}),
        });
      }
    },
    /** Never answer the next N requests to this route, the way a stalled provider does. */
    hangNext: (path, n = 1, method = "POST") => {
      hangs.set(`${method} ${path}`, n);
    },
    /** Stop holding any open sockets, so a hung request cannot keep the stub alive. */
    closeHanging: () => {
      hangs.clear();
      server.closeAllConnections?.();
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};
