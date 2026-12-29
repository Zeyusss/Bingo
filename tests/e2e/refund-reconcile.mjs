// The refund reconcile, end to end: settlePendingRefund run against a real
// database and the real provider functions, with the Stripe stub answering.
// The job's per-order step is bundled the way coupon-usage-reconcile.cli.ts is
// and run as a child process, so what is exercised is the code the scheduled job
// runs, not a mock of it.
//
// The half that matters is "must not issue": a refund created twice, or created
// when the provider already holds one, is money out of the door. Every case here
// counts the POST /v1/refunds the stub received, and the one positive control
// proves the count can move, so a zero is a measurement and not a blind spot.
// The address id every fixture order carries. It has to be ObjectId-shaped: `address.id` is
// `@db.ObjectId`, and `getOrderDetails` reads the address by this value whenever it is set, so the
// bare string it used to be ("addr") made that read raise P2023 and the error middleware answer 400
// "Invalid id." on a route that was working. No address row holds this id, so the read finds nothing
// and the order renders without one - which is all a fixture order has.
const FIXTURE_ADDRESS_ID = "000000000000000000000000";

import { execFileSync, spawn } from "child_process";

const BUNDLE = "node_modules/.cache/settle-pending-refund.cjs";

export const buildSettleCli = () =>
  execFileSync(
    "npx",
    [
      "esbuild",
      "apps/order-service/src/jobs/settle-pending-refund.cli.ts",
      "--bundle", "--platform=node", "--format=cjs", "--target=node20",
      "--external:@prisma/client",
      `--outfile=${BUNDLE}`,
      "--log-level=warning",
    ],
    { encoding: "utf8" },
  );

// Asynchronous on purpose: the stub answers from this process, and a blocking
// child call would stop it answering, so every provider read would time out.
const settle = (orderId) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, orderId], { env: process.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => {
      const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      if (code !== 0 || !line) return reject(new Error(`settle exited ${code}: ${err || out}`));
      resolve(JSON.parse(line));
    });
  });

export const refundReconcileChecks = async ({ check, expect, prisma, stripeStub, run, state }) => {
  buildSettleCli();
  const product = state.productA;
  const total = product.regular_price;
  const minor = Math.round(total * 100);

  // A cancelled card order whose refund is still pending, on its own intent so no
  // check can see another's refunds.
  const seed = async (tag, price = {}) => {
    const intentId = `pi_e2e_reconcile_${tag}_${run}`;
    const order = await prisma.orders.create({
      data: {
        shopId: state.shopId,
        userId: state.userId,
        products: [product.id],
        total,
        status: "Cancelled",
        deliveryStatus: "Cancelled",
        refundStatus: "pending",
        ...price,
        paymentMethod: "Credit Card",
        paymentIntentId: intentId,
        sessionId: `sess-${run}-reconcile-${tag}`,
        shippingAddressId: FIXTURE_ADDRESS_ID,
        shippingAddressSnapshot: { name: "E2E", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
        items: { create: [{ productId: product.id, quantity: 1, price: product.regular_price, selectedOptions: {} }] },
      },
    });
    stripeStub.setIntent(intentId, { amount: minor, currency: "egp" });
    return { order, intentId };
  };
  const creates = (from) =>
    stripeStub.calls.slice(from).filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  const row = (id) => prisma.orders.findUnique({ where: { id } });

  await check("reconcile control: a pending refund the provider has none of is issued once", async () => {
    const { order } = await seed("control", {
      refundOwedMinor: minor,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
    });
    const from = stripeStub.calls.length;
    const r = await settle(order.id);
    expect(creates(from).length === 1, `${creates(from).length} refund creates, expected exactly one`);
    expect(r.state === "refunded", `state is ${r.state}`);
    const after = await row(order.id);
    expect(after.refundStatus === "refunded", `refundStatus is ${after.refundStatus}`);
  });

  await check("reconcile must not issue: a refund for this order already paid out is recorded, not issued again", async () => {
    const { order, intentId } = await seed("paid");
    stripeStub.seedRefund(intentId, { status: "succeeded", amount: minor, metadata: { orderId: order.id } });
    const from = stripeStub.calls.length;
    const r = await settle(order.id);
    expect(creates(from).length === 0, `${creates(from).length} refund creates, expected none`);
    expect(r.state === "refunded", `state is ${r.state}`);
    const after = await row(order.id);
    expect(after.refundStatus === "refunded", `refundStatus is ${after.refundStatus}`);
    expect(after.refundedMinor === minor, `refundedMinor is ${after.refundedMinor}`);
  });

  await check("reconcile must not issue: a refund the provider is still moving stays pending and is not issued again", async () => {
    const { order, intentId } = await seed("inflight");
    stripeStub.seedRefund(intentId, { status: "pending", amount: minor, metadata: { orderId: order.id } });
    const from = stripeStub.calls.length;
    const r = await settle(order.id);
    expect(creates(from).length === 0, `${creates(from).length} refund creates, expected none`);
    expect(r.state === "pending", `state is ${r.state}`);
    const after = await row(order.id);
    expect(after.refundStatus === "pending", `refundStatus is ${after.refundStatus}, a refund still moving was closed`);
  });

  await check("reconcile must not issue: a live refund that cannot be attributed is left for a person", async () => {
    const { order, intentId } = await seed("orphan");
    stripeStub.seedRefund(intentId, { status: "succeeded", amount: minor + 500, metadata: null });
    const from = stripeStub.calls.length;
    const r = await settle(order.id);
    expect(creates(from).length === 0, `${creates(from).length} refund creates, expected none`);
    expect(r.state === "pending", `state is ${r.state}`);
    const after = await row(order.id);
    expect(after.refundStatus === "pending", `refundStatus is ${after.refundStatus}`);
  });

  await check("reconcile must not issue: a provider that cannot be read decides nothing and counts no attempt", async () => {
    const { order } = await seed("unreadable");
    // Every list the job makes is held: the check, and the client's retries.
    stripeStub.hangNext("/v1/refunds", 8, "GET");
    const from = stripeStub.calls.length;
    let r;
    try {
      r = await settle(order.id);
    } finally {
      stripeStub.closeHanging();
    }
    expect(creates(from).length === 0, `${creates(from).length} refund creates, expected none`);
    expect(r.state === "pending", `state is ${r.state}`);
    const after = await row(order.id);
    // The row a provider could not be read for is marked `unverified`, not left `pending`: it is a
    // question about the money rather than an answer, and the sweep asks it again on every pass.
    // The intent of this case is unchanged - nothing was decided and no attempt was counted.
    expect(after.refundStatus === "unverified", `refundStatus is ${after.refundStatus}, a row nobody could read was left as an ordinary pending refund`);
    expect((after.refundAttempts ?? 0) === 0, `an outage counted ${after.refundAttempts} attempts`);
  });
};
