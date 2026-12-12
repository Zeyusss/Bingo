// Parallel claims of one coupon through the real claimCouponForCheckout, against
// the real database. A mock cannot say what two claims that land together do;
// only the store's own serialisation can.
import { execFileSync, spawn } from "child_process";

const BUNDLE = "node_modules/.cache/coupon-claim-entry.cjs";

const build = () =>
  execFileSync(
    "npx",
    [
      "esbuild", "tests/e2e/coupon-claim-entry.ts",
      "--bundle", "--platform=node", "--format=cjs", "--target=node20",
      "--external:@prisma/client", `--outfile=${BUNDLE}`, "--log-level=warning",
    ],
    { encoding: "utf8" },
  );

const claim = (mode, n, tag) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, mode, String(n), tag], { env: process.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => {
      const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      if (code !== 0 || !line) return reject(new Error(`claim run exited ${code}: ${err || out}`));
      resolve(JSON.parse(line));
    });
  });

export const couponClaimRaceChecks = async ({ check, expect, run }) => {
  build();

  await check("coupon claims: one buyer's allowance of one use is taken once by claims that land together", async () => {
    // Six rounds, because a race that is missed once is not a guard.
    for (let round = 0; round < 6; round++) {
      const r = await claim("per-user", 6, `${run}-pu${round}`);
      expect(r.admitted === 1, `round ${round}: ${r.admitted} of 6 claims admitted for a one-use allowance`);
      expect(r.usage.length === 1 && r.usage[0] === 1, `round ${round}: the allowance reads ${JSON.stringify(r.usage)}`);
    }
  });

  // PINNED LOOSENESS, NOT CORRECT BEHAVIOUR. Do not read this as approval.
  // The shop-wide cap (maxUses) at claim time is read-then-write in
  // coupon-claim.ts: it counts live claims, then upserts, so claims that land
  // together are all admitted. The code cannot be oversold, because completion
  // takes the use with a compare-and-set and refunds a card order that loses it
  // (shared.ts, orders.ts CouponCapReachedError), so the cost is a late refusal
  // for the losers. This check pins today's behaviour so that guarding the cap
  // flips it on purpose. It waits on the register row for the claim-stage cap;
  // when that row is fixed, this check must assert admitted === 1 and be renamed.
  //
  // It is a pinned check, not a passing one: the harness prints PINNED, the table row says "pinned,
  // not coverage" and names the row, and the count in the summary keeps it out of the passes. A
  // green check whose name says the behaviour is unenforced is a report claiming coverage it does
  // not have, which is why the third state exists rather than a PASS with a caveat in its name.
  await check("coupon claims: the claim-stage cap admits every claim that lands together", async () => {
    let overAdmitted = 0;
    for (let round = 0; round < 6; round++) {
      const r = await claim("cap", 6, `${run}-cap${round}`);
      expect(r.admitted >= 1, `round ${round}: no claim was admitted on a one-use code`);
      if (r.admitted > 1) overAdmitted += 1;
    }
    // Not asserted per round: whether two land together is the store's timing.
    // Asserted across rounds: at least one over-admitted proves the looseness is
    // still there, and a run that never over-admits means the cap was guarded and
    // this check is stale.
    expect(overAdmitted > 0, "no round admitted more than the cap: the claim-stage cap now holds, so this check is stale and must assert it instead");
  }, { pinned: "the register row for the claim-stage coupon cap" });
};
