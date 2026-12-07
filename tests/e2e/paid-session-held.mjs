// A paid session that completion refuses ends one of two ways, and the webhook
// must be able to tell them apart. When a case holds the order's money nothing
// is refunded and nothing is closed, and handlePaidOrderCannotComplete says so
// ("held"); the webhook then hands its event claim back and answers 500, so
// Stripe redelivers instead of the charged card being marked done forever.
//
// Both halves are checked against a real replica set and the real function: the
// held session moves no money and the caller is told, and an unheld session
// still refunds and still reports itself handled.
//
// Where the doubles stop being evidence: the Stripe stub counts the refund
// creates this code attempts and is not evidence about Stripe, and this file
// does not drive the route - the 500 and the claim release are the caller's two
// lines, pinned by tests/unit/paid-session-ack.spec.ts on the decision they
// both read.
import { execFileSync, spawn } from "child_process";

const BUNDLE = "node_modules/.cache/paid-session-held-entry.cjs";

const run1 = (mode, tag, intentId, extraEnv = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, mode, tag, intentId], { env: { ...process.env, ...extraEnv } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => {
      const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      if (code !== 0 || !line) return reject(new Error(`${mode} run exited ${code}: ${err || out}`));
      resolve(JSON.parse(line));
    });
  });

const refundCreatesSince = (stripeStub, from) =>
  stripeStub.calls.slice(from).filter((c) => c.method === "POST" && c.path === "/v1/refunds");

export const paidSessionHeldChecks = async ({ check, expect, stripeStub, run }) => {
  execFileSync(
    "npx",
    [
      "esbuild", "tests/e2e/paid-session-held-entry.ts", "--bundle", "--platform=node", "--format=cjs",
      "--target=node20", "--external:@prisma/client", `--outfile=${BUNDLE}`, "--log-level=warning",
    ],
    { encoding: "utf8" },
  );

  await check("a paid session held by a case refunds nothing, closes nothing, and tells the caller it was held", async () => {
    const intentId = `pi_held_${run}`;
    stripeStub.setIntent(intentId, { amount: 12000, amount_received: 12000, currency: "egp" });
    const from = stripeStub.calls.length;
    const r = await run1("held", run, intentId);
    const creates = refundCreatesSince(stripeStub, from);
    expect(creates.length === 0, `${creates.length} refund creates, expected none while a case holds the money`);
    expect(r.outcome === "held", `the function answered ${JSON.stringify(r.outcome)}; the caller only skips the ack on "held"`);
    expect(r.status === "pending_payment", `status is ${r.status}; nothing is closed while a case holds the money`);
    expect(r.refundStatus === null, `refundStatus is ${r.refundStatus}; none is written on this path`);
    expect(r.notificationsAdded === (r.adminExists ? 1 : 0), `${r.notificationsAdded} notifications with adminExists=${r.adminExists}`);
    expect(r.obligation?.status === "held", `obligation is ${JSON.stringify(r.obligation)}; this record is what outlives Stripe's retries`);
    expect(r.obligation?.amountMinor === 12000, `obligation amountMinor is ${r.obligation?.amountMinor}, expected 12000`);
    expect(r.obligation?.orders === 1, `obligation carries ${r.obligation?.orders} order(s), expected 1`);
  });

  await check("an unheld session still refunds, closes, and reports itself handled", async () => {
    const intentId = `pi_unheld_${run}`;
    stripeStub.setIntent(intentId, { amount: 12000, amount_received: 12000, currency: "egp" });
    const from = stripeStub.calls.length;
    const r = await run1("unheld", run, intentId);
    const creates = refundCreatesSince(stripeStub, from);
    expect(r.outcome === "refunded", `the function answered ${JSON.stringify(r.outcome)}; an unheld session must ack`);
    expect(creates.length === 1, `${creates.length} refund creates, expected exactly one`);
    expect(r.status === "Cancelled", `status is ${r.status}; the session closes`);
    expect(r.refundStatus === "refunded", `refundStatus is ${r.refundStatus}; the refund is recorded`);
    expect(r.obligation === null, `an unheld session left an obligation: ${JSON.stringify(r.obligation)}`);
  });

  // The provider cannot be read: nothing is sent on a guess, nothing is queued,
  // and the caller must not ack either. Pointed at a port with nothing on it, so
  // the retrieve fails the way an outage makes it fail.
  await check("a session whose payment could not be read is not acked either", async () => {
    const intentId = `pi_unread_${run}`;
    const from = stripeStub.calls.length;
    const r = await run1("unread", run, intentId, { STRIPE_API_PORT: "12199" });
    const creates = refundCreatesSince(stripeStub, from);
    expect(r.outcome === "unread", `the function answered ${JSON.stringify(r.outcome)}; a failed provider read is not a settled session`);
    expect(creates.length === 0, `${creates.length} refund creates, expected none on a failed provider read`);
    expect(r.status === null, `an order was found (${r.status}); this check needs a session with nothing left to close`);
  });
};
