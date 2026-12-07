// The two reconcile jobs, end to end against the real database.
//
// These jobs are the only thing that heals counter drift, and their failure mode
// is not an exception: a run that stops records a result, and whether anyone
// hears about it depends on which branch it took. A mock cannot tell the two
// silences apart, and that distinction is the whole point:
//
//   repaired something, nothing to tell anyone  - the silence is correct;
//   could not read what it was looking at, said nothing - the silence is the
//   defect, and it is the one that leaves counters drifting unnoticed.
//
// So each check asserts both halves: what the run says, and what the database
// holds afterwards. A check that only looked for "no alert" would pass for both.
import { execFileSync, spawn } from "child_process";
import { randomBytes } from "node:crypto";

const BUNDLE = "node_modules/.cache/reconcile-jobs-entry.mjs";

// See tests/e2e/README.md: esm plus external packages, or the bundle dies on a
// dynamic require inside kafkajs.
const build = () =>
  execFileSync(
    "npx",
    [
      "esbuild", "tests/e2e/reconcile-jobs-entry.ts",
      "--bundle", "--platform=node", "--format=esm", "--target=node20",
      "--packages=external", `--outfile=${BUNDLE}`, "--log-level=warning",
    ],
    { encoding: "utf8" },
  );

const runJob = (kind) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE, kind], { env: process.env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => {
      const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      if (code !== 0 || !line) return reject(new Error(`reconcile job ${kind} exited ${code}: ${err || out}`));
      resolve(JSON.parse(line));
    });
  });

const oid = () => randomBytes(12).toString("hex");
const insert = (prisma, collection, documents) =>
  prisma.$runCommandRaw({ insert: collection, documents });
const findOne = async (prisma, collection, id) => {
  const r = await prisma.$runCommandRaw({ find: collection, filter: { _id: { $oid: id } }, limit: 1 });
  return r.cursor.firstBatch[0];
};
const remove = (prisma, collection, filter) =>
  prisma.$runCommandRaw({ delete: collection, deletes: [{ q: filter, limit: 0 }] });

export const reconcileJobChecks = async ({ check, expect, prisma, run }) => {
  build();

  await check("reconcile: a counter the job can repair is repaired, and the admin is not told, because there is nothing to tell", async () => {
    const couponId = oid();
    try {
      await insert(prisma, "discount_codes", [
        { _id: { $oid: couponId }, discountCode: `E2E-RECONCILE-${run}`, usedCount: 0 },
      ]);
      await insert(prisma, "coupon_redemptions", [{ couponId }, { couponId }]);

      const { result, alerts } = await runJob("coupon");

      expect(result.fixed >= 1, `the run repaired ${result.fixed} coupons, expected at least the one seeded here`);
      expect(alerts.length === 0, `the admin was told ${JSON.stringify(alerts)} about a run that repaired a counter`);

      const after = await findOne(prisma, "discount_codes", couponId);
      expect(
        after.usedCount === 2,
        `the stored usedCount is ${after.usedCount}, expected the 2 redemptions: the run reported a repair that did not land`,
      );
    } finally {
      await remove(prisma, "coupon_redemptions", { couponId });
      await remove(prisma, "discount_codes", { _id: { $oid: couponId } });
    }
  });

  // What a row the schema cannot read actually does is throw out of the run, not
  // reach the "cannot read this key" branch: measured on this client (6.10.1), a
  // numeric or null couponId makes Prisma's groupBy fail with P2023 before the
  // util sees a group. So the check is that the failure is loud - the job does
  // not report a clean result over a collection it could not read, and it writes
  // nothing - which is the property that matters and the one a catch-all in the
  // job would quietly remove.
  await check("reconcile: a redemption row the schema cannot read fails the run loudly, and nothing is written", async () => {
    const couponId = oid();
    try {
      await insert(prisma, "discount_codes", [
        { _id: { $oid: couponId }, discountCode: `E2E-RECONCILE-STOP-${run}`, usedCount: 0 },
      ]);
      await insert(prisma, "coupon_redemptions", [{ couponId }, { note: "no couponId at all" }]);

      let failed = null;
      try {
        await runJob("coupon");
      } catch (error) {
        failed = String(error.message || error);
      }
      expect(failed !== null, "the run reported a clean result over a collection it could not read");
      expect(/P2023|incompatible value|cannot read/i.test(failed), `the run failed for some other reason: ${failed}`);

      const after = await findOne(prisma, "discount_codes", couponId);
      expect(
        after.usedCount === 0,
        `the stored usedCount is ${after.usedCount}: a run that could not read every row wrote a count anyway`,
      );
    } finally {
      await remove(prisma, "coupon_redemptions", { $or: [{ couponId }, { note: "no couponId at all" }] });
      await remove(prisma, "discount_codes", { _id: { $oid: couponId } });
    }
  });
};
