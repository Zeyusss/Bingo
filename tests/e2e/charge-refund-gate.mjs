// The money gate on charge.refunded, end to end: a signed event in, and what the
// order row says afterwards.
//
// Why this file exists. Until the stub learned GET /v1/charges/<id>, the handler's
// only way to read a charge's refunds was `stripe.charges.retrieve(...)`, the stub
// answered 404, the SDK threw, the catch at orders.ts:205 logged "Could not read
// the refund list" and returned null - and every refund sentence and every gate
// decision downstream of that read was taken on a list that had never been read.
// The e2e refund checks were green and said nothing about the branch they claimed
// to cover. So each case here asserts three things, and the middle one is the one
// that was missing:
//
//   1. the row's refundStatus, because that is the state the gate actually wrote;
//   2. the charge route was hit and answered 200, because a sentence can be written
//      from an inline payload without the provider ever being asked;
//   3. the refundNote sentence, because the two arms write different ones.
//
// The sentence pairs are also the mis-seed detector, and that is not obvious from
// the assertions, so it is written down here. When the list cannot be read the note
// is "Stripe reports this payment refunded in full, but its refund list could not
// be read, so the money is not recorded as back." When the list was read and a
// refund has not settled it is "Stripe has a refund on this payment that has not
// settled (pending), so the money is not back yet." A fixture that seeds the charge
// under the wrong id, or forgets to seed it, produces the first sentence - the same
// one a genuine provider outage produces - and the status assertion on the call log
// names it as a 404 rather than leaving it to be deduced from a plausible note.

// The address id every fixture order carries. It has to be ObjectId-shaped: `address.id` is
// `@db.ObjectId`, and `getOrderDetails` reads the address by this value whenever it is set, so the
// bare string it used to be ("addr") made that read raise P2023 and the error middleware answer 400
// "Invalid id." on a route that was working. No address row holds this id, so the read finds nothing
// and the order renders without one - which is all a fixture order has.
const FIXTURE_ADDRESS_ID = "000000000000000000000000";

export const chargeRefundGateChecks = async ({ check, expect, prisma, stripeStub, run, state, gateway, signStripe, freshIp }) => {
  const product = state.productA;
  const total = product.regular_price;
  const minor = Math.round(total * 100);

  const UNREADABLE = "its refund list could not be read";
  const UNSETTLED = "has not settled (pending)";
  const TO_A_PERSON = "A person has to confirm it at the payment provider";

  // Each case gets its own intent and charge, so no case can see another's refunds
  // and a 404 can only mean this case's seed is wrong.
  const seedOrder = async (tag, { status }) => {
    const intentId = `pi_e2e_gate_${tag}_${run}`;
    const chargeId = `ch_e2e_gate_${tag}_${run}`;
    const order = await prisma.orders.create({
      data: {
        shopId: state.shopId,
        userId: state.userId,
        products: [product.id],
        total,
        status,
        deliveryStatus: status === "Cancelled" ? "Cancelled" : "Pending",
        paymentMethod: "Credit Card",
        paymentIntentId: intentId,
        sessionId: `sess-${run}-gate-${tag}`,
        shippingAddressId: FIXTURE_ADDRESS_ID,
        shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
        items: { create: [{ productId: product.id, quantity: 1, price: product.regular_price, selectedOptions: {} }] },
      },
    });
    stripeStub.setIntent(intentId, { amount: minor, currency: "egp" });
    return { order, intentId, chargeId };
  };

  const seedCharge = (chargeId, intentId, refunds) =>
    stripeStub.setCharge(chargeId, { amount: minor, payment_intent: intentId, refunds });

  const refund = (id, status) => ({
    id,
    object: "refund",
    status,
    amount: minor,
    currency: "egp",
  });

  // The event a charge.refunded delivery carries on API 2022-11-15 and later: the
  // charge, with amount_refunded and refunded set, and no refunds list - the object
  // no longer auto-expands it, and a webhook event cannot be expanded at all. A
  // fixture that puts a list here would be testing a payload the real stack never
  // sends, which is the shortcut this check is built to refuse.
  const event = (chargeId, intentId, extra = {}) => ({
    id: `evt_${run}_${chargeId}`,
    object: "event",
    type: "charge.refunded",
    data: {
      object: {
        id: chargeId,
        object: "charge",
        payment_intent: intentId,
        amount: minor,
        amount_refunded: minor,
        refunded: true,
        currency: "egp",
        status: "succeeded",
        ...extra,
      },
    },
  });

  const deliver = async (payload) => {
    const raw = JSON.stringify(payload);
    // A fresh forwarded address per delivery: the webhook path is rate limited per
    // client, and a check that shares one bucket with the limiter check would fail
    // for a reason that has nothing to do with refunds.
    const res = await fetch(`${gateway}/order/api/create-order`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": signStripe(raw),
        "x-forwarded-for": freshIp(),
      },
      body: raw,
    });
    const text = await res.text();
    return { status: res.status, text };
  };

  const readsSince = (from, chargeId) =>
    stripeStub.calls.slice(from).filter((c) => c.method === "GET" && c.path === `/v1/charges/${chargeId}`);

  const row = (id) => prisma.orders.findUnique({ where: { id } });

  const assertProviderWasRead = (from, chargeId, label) => {
    const reads = readsSince(from, chargeId);
    expect(reads.length >= 1, `${label}: the handler never asked the provider for charge ${chargeId}, so the gate ran on the payload`);
    expect(
      reads.every((c) => c.status === 200),
      `${label}: the charge read answered ${reads.map((c) => c.status).join(",")}, not 200 - a mis-seed or a provider failure, and the note alone cannot tell them apart`,
    );
  };

  await check("gate: a pending refund leaves a cancelled order pending, with the sentence that says why", async () => {
    const { order, intentId, chargeId } = await seedOrder("pending-cancelled", { status: "Cancelled" });
    seedCharge(chargeId, intentId, [refund(`re_${chargeId}_1`, "pending")]);
    const from = stripeStub.calls.length;
    const wh = await deliver(event(chargeId, intentId));
    expect(wh.status === 200, `the webhook answered ${wh.status}: ${wh.text.slice(0, 200)}`);
    assertProviderWasRead(from, chargeId, "pending/cancelled");
    const after = await row(order.id);
    expect(after.refundStatus === "pending", `refundStatus is ${after.refundStatus}, expected pending: a refund that has not settled was recorded as back`);
    expect(
      String(after.refundNote ?? "").includes(UNSETTLED),
      `refundNote is ${JSON.stringify(after.refundNote)}, expected the unsettled sentence`,
    );
    // The money column, not just the status. This arm deliberately does not record the
    // amount as back, so a change that starts writing it is a change in what the row
    // claims about the buyer's money and has to red here.
    expect(
      after.refundedMinor == null,
      `refundedMinor is ${after.refundedMinor}: a refund that has not settled was recorded as money back`,
    );
  });

  await check("gate: a pending refund on a paid order goes to a person rather than to a job that never looks at it", async () => {
    const { order, intentId, chargeId } = await seedOrder("pending-paid", { status: "Paid" });
    seedCharge(chargeId, intentId, [refund(`re_${chargeId}_1`, "requires_action")]);
    const from = stripeStub.calls.length;
    const wh = await deliver(event(chargeId, intentId));
    expect(wh.status === 200, `the webhook answered ${wh.status}: ${wh.text.slice(0, 200)}`);
    assertProviderWasRead(from, chargeId, "pending/paid");
    const after = await row(order.id);
    expect(after.refundStatus === "manual", `refundStatus is ${after.refundStatus}, expected manual: the reconciliation job only sweeps Cancelled orders`);
    expect(
      String(after.refundNote ?? "").includes(TO_A_PERSON),
      `refundNote is ${JSON.stringify(after.refundNote)}, expected the sentence that hands it to a person`,
    );
    expect(
      after.refundedMinor == null,
      `refundedMinor is ${after.refundedMinor}: a refund handed to a person was recorded as money back`,
    );
  });

  await check("gate: a refund that has settled marks the order refunded and clears the note", async () => {
    const { order, intentId, chargeId } = await seedOrder("settled", { status: "Cancelled" });
    seedCharge(chargeId, intentId, [refund(`re_${chargeId}_1`, "succeeded")]);
    const from = stripeStub.calls.length;
    const wh = await deliver(event(chargeId, intentId));
    expect(wh.status === 200, `the webhook answered ${wh.status}: ${wh.text.slice(0, 200)}`);
    assertProviderWasRead(from, chargeId, "settled");
    const after = await row(order.id);
    expect(after.refundStatus === "refunded", `refundStatus is ${after.refundStatus}, expected refunded`);
    expect(after.refundNote === null, `refundNote is ${JSON.stringify(after.refundNote)}, expected null on a settled refund`);
    // The figure the file is named for. A settled refund has to record the money it
    // moved, in minor units, equal to the order's own total - status and sentence can
    // both be right on a row that recorded nothing.
    expect(
      after.refundedMinor === minor,
      `refundedMinor is ${after.refundedMinor}, expected the order's ${minor}: a settled refund recorded no money, or the wrong amount`,
    );
  });

  await check("gate: an empty inline list is not evidence, so the provider is still asked", async () => {
    // The payload carries refunds:{data:[]} while the charge reports the full amount
    // refunded. readChargeRefundList refuses that as a list (:155-161), so the read
    // has to happen. If the handler ever trusts an empty inline list again, this
    // case marks the order refunded and the note assertion fails with it.
    const { order, intentId, chargeId } = await seedOrder("inline-empty", { status: "Cancelled" });
    seedCharge(chargeId, intentId, [refund(`re_${chargeId}_1`, "pending")]);
    const from = stripeStub.calls.length;
    const wh = await deliver(event(chargeId, intentId, { refunds: { object: "list", data: [], has_more: false, total_count: 0 } }));
    expect(wh.status === 200, `the webhook answered ${wh.status}: ${wh.text.slice(0, 200)}`);
    assertProviderWasRead(from, chargeId, "inline-empty");
    const after = await row(order.id);
    expect(after.refundStatus === "pending", `refundStatus is ${after.refundStatus}: an empty inline list was taken as the whole list`);
    expect(
      String(after.refundNote ?? "").includes(UNSETTLED),
      `refundNote is ${JSON.stringify(after.refundNote)}, expected the unsettled sentence read from the provider`,
    );
    expect(
      after.refundedMinor == null,
      `refundedMinor is ${after.refundedMinor}: an unread inline list still ended with the money recorded as back`,
    );
  });

  await check("gate control: a charge the stub was never given answers 404, and that is a different sentence", async () => {
    // The control that proves the assertions above can move. Nothing is seeded, so
    // the read answers 404 and the handler takes the unreadable arm. Two facts are
    // asserted: the call log carries the 404 (so a mis-seed is named rather than
    // inferred), and the note is the unreadable sentence rather than the unsettled
    // one - which is what makes "has not settled (pending)" a mis-seed detector.
    const { order, intentId, chargeId } = await seedOrder("missing", { status: "Cancelled" });
    const from = stripeStub.calls.length;
    const wh = await deliver(event(chargeId, intentId));
    expect(wh.status === 200, `the webhook answered ${wh.status}: ${wh.text.slice(0, 200)}`);
    const reads = readsSince(from, chargeId);
    expect(reads.length >= 1, `the handler never asked for charge ${chargeId}`);
    expect(
      reads.every((c) => c.status === 404 && c.failed === true),
      `the charge read answered ${reads.map((c) => c.status).join(",")}, expected 404 - an unseeded charge must not be invented`,
    );
    const after = await row(order.id);
    expect(after.refundStatus !== "refunded", `refundStatus is ${after.refundStatus}: an unreadable list was read as money back`);
    expect(
      String(after.refundNote ?? "").includes(UNREADABLE),
      `refundNote is ${JSON.stringify(after.refundNote)}, expected the unreadable sentence`,
    );
    expect(
      !String(after.refundNote ?? "").includes(UNSETTLED),
      `refundNote is ${JSON.stringify(after.refundNote)}: the unreadable arm wrote the unsettled sentence, so the two arms cannot be told apart`,
    );
    expect(
      after.refundedMinor == null,
      `refundedMinor is ${after.refundedMinor}: a provider read that answered 404 still recorded money as back`,
    );
  });
};
