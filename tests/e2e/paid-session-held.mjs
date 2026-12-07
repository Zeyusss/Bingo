// PINS TODAY'S BEHAVIOUR; NOT AN ENDORSEMENT OF IT. Waiting on the register row
// "a paid session held by a case is neither refunded nor closed".
//
// When completion refuses a paid card order (here: the coupon can no longer be
// applied) and a case holds the order's money, handlePaidOrderCannotComplete
// refunds nothing, closes nothing, writes no refundStatus and returns as though
// the session were handled, so the webhook answers 200 and marks the event
// processed. The card stays charged and the order stays pending_payment. The only
// trace is one admin notification (none, if no admin account exists).
//
// What revisits such an order is the lifecycle sweep, not this path: the abandon
// sweep skips an order whose payment intent is live (order-lifecycle.job.ts:433),
// so the row sits in pending_payment, and the 48-hour digest
// (lifecycle-alerts.ts:61, filter at lifecycle-alert-filters.ts:37) names it to
// an admin. That is a person being told, not money moving.
//
// If this behaviour is changed, this check must change on purpose.
import { execFileSync, spawn } from "child_process";

const BUNDLE = "node_modules/.cache/paid-session-held-entry.cjs";

const run1 = (tag) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, tag], { env: process.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => {
      const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      if (code !== 0 || !line) return reject(new Error(`held run exited ${code}: ${err || out}`));
      resolve(JSON.parse(line));
    });
  });

export const paidSessionHeldChecks = async ({ check, expect, stripeStub, run }) => {
  execFileSync(
    "npx",
    [
      "esbuild", "tests/e2e/paid-session-held-entry.ts", "--bundle", "--platform=node", "--format=cjs",
      "--target=node20", "--external:@prisma/client", `--outfile=${BUNDLE}`, "--log-level=warning",
    ],
    { encoding: "utf8" },
  );
  await check("KNOWN GAP (pinned): a paid session held by a case is neither refunded nor closed, and the caller sees it as handled", async () => {
    const from = stripeStub.calls.length;
    const r = await run1(run);
    const creates = stripeStub.calls.slice(from).filter((c) => c.method === "POST" && c.path === "/v1/refunds");
    expect(creates.length === 0, `${creates.length} refund creates, expected none while a case holds the money`);
    expect(r.returned === null, `the function returned ${JSON.stringify(r.returned)}; the caller treats a bare return as handled`);
    expect(r.status === "pending_payment", `status is ${r.status}; nothing is closed today`);
    expect(r.refundStatus === null, `refundStatus is ${r.refundStatus}; none is written today`);
    expect(r.notificationsAdded === (r.adminExists ? 1 : 0), `${r.notificationsAdded} notifications with adminExists=${r.adminExists}`);
  });
};
