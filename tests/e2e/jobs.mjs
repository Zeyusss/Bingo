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
import { createRequire as createEsmRequire } from "node:module";
const requireFromEsm = createEsmRequire(import.meta.url);
const { assertTestDatabase } = requireFromEsm("../support/test-database.js");
// This run deletes rows by query against whatever DATABASE_URL names.
assertTestDatabase(process.env.DATABASE_URL, "tests/e2e/jobs.mjs");
import { randomBytes } from "node:crypto";

const BUNDLE = "node_modules/.cache/reconcile-jobs-entry.mjs";
const CARD_LOCK = "cron-lock:order-card-delivery";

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
const find = async (prisma, collection, filter) => {
  const r = await prisma.$runCommandRaw({ find: collection, filter, limit: 20 });
  return r.cursor.firstBatch;
};

const remove = (prisma, collection, filter) =>
  prisma.$runCommandRaw({ delete: collection, deletes: [{ q: filter, limit: 0 }] });

const seedAdmin = async (prisma, id) => {
  const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await insert(prisma, "users", [{
    _id: { $oid: id }, email: `reconcile-admin-${id}@bingo.test`, role: "admin",
    createdAt: { $date: longAgo.toISOString() }, updatedAt: { $date: longAgo.toISOString() },
  }]);
};

export const reconcileJobChecks = async ({ check, expect, prisma, redis, run }) => {
  build();

  await check("reconcile: a counter the job can repair is repaired, and the admin is not told, because there is nothing to tell", async () => {
    const couponId = oid();
    const adminId = oid();
    try {
      await seedAdmin(prisma, adminId);
      await insert(prisma, "discount_codes", [
        { _id: { $oid: couponId }, discountCode: `E2E-RECONCILE-${run}`, usedCount: 0 },
      ]);
      await insert(prisma, "coupon_redemptions", [{ couponId }, { couponId }]);

      const { result } = await runJob("coupon");

      expect(result.fixed >= 1, `the run repaired ${result.fixed} coupons, expected at least the one seeded here`);
      const told = await find(prisma, "notifications", { receiverId: { $oid: adminId } });
      expect(told.length === 0, `the admin was told ${JSON.stringify(told.map((n) => n.title))} about a run that repaired a counter`);

      const after = await findOne(prisma, "discount_codes", couponId);
      expect(
        after.usedCount === 2,
        `the stored usedCount is ${after.usedCount}, expected the 2 redemptions: the run reported a repair that did not land`,
      );
    } finally {
      await remove(prisma, "notifications", { receiverId: { $oid: adminId } });
      await remove(prisma, "users", { _id: { $oid: adminId } });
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

  // The card-delivery sweep is the instrument that makes a stuck card order
  // visible: the seller is reminded while the order waits, and the admin is
  // named once it is a week old. Nothing about it moves money, which is exactly
  // why a silent failure would sit unnoticed - so the check pins the two
  // notifications and pins that the order itself was not touched.
  await check("card delivery: the seller is reminded, the admin is named, and the order is left exactly as it was", async () => {
    const shopId = oid();
    const sellerId = oid();
    const adminId = oid();
    const orderId = oid();
    const eightDaysAgo = { $date: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() };
    try {
      // The card sweep takes the cron lock, so a lock left by an earlier run
      // would make this one skip - and a skipped run must never read as a pass,
      // which is why the result is asserted to be a run rather than a skip.
      await redis.del(CARD_LOCK);
      await insert(prisma, "shops", [{
        _id: { $oid: shopId }, name: `E2E Card Shop ${run}`, slug: `e2e-card-shop-${run}`,
        sellerId: { $oid: sellerId },
        category: [], address: "e2e", createdAt: eightDaysAgo, updatedAt: eightDaysAgo,
      }]);
      await insert(prisma, "users", [
        { _id: { $oid: sellerId }, email: `card-seller-${run}@bingo.test`, role: "seller", createdAt: eightDaysAgo, updatedAt: eightDaysAgo },
        { _id: { $oid: adminId }, email: `card-admin-${run}@bingo.test`, role: "admin", createdAt: eightDaysAgo, updatedAt: eightDaysAgo },
      ]);
      await insert(prisma, "orders", [{
        _id: { $oid: orderId },
        shopId: { $oid: shopId },
        userId: { $oid: sellerId },
        products: [],
        total: 100,
        status: "Paid",
        paymentMethod: "Credit Card",
        isDeleted: false,
        createdAt: eightDaysAgo,
        updatedAt: eightDaysAgo,
      }]);

      const { result } = await runJob("card");
      expect(result.skipped !== true, "the run skipped: the cron lock was still held, so nothing was measured");
      const details = result.details ?? {};

      expect(details.reminded >= 1, `the run reminded ${details.reminded} sellers, expected at least the one seeded here`);
      expect(details.overdue >= 1, `the run counted ${details.overdue} overdue card orders, expected at least the one seeded here`);

      const sellerNotes = await find(prisma, "notifications", { receiverId: { $oid: sellerId } });
      expect(
        sellerNotes.some((n) => /not marked delivered/.test(n.message) && n.redirect_link === `/order/${orderId}`),
        `the seller was not reminded about this order: ${JSON.stringify(sellerNotes.map((n) => n.title))}`,
      );

      const adminNotes = await find(prisma, "notifications", { receiverId: { $oid: adminId } });
      expect(
        adminNotes.some((n) => /not marked delivered/.test(n.message) && n.redirect_link === "/dashboard/orders"),
        `the admin was not told about the overdue card orders: ${JSON.stringify(adminNotes.map((n) => n.title))}`,
      );

      const after = await findOne(prisma, "orders", orderId);
      expect(after.status === "Paid", `the run changed the order status to ${after.status}`);
      expect(after.deliveryStatus === undefined || after.deliveryStatus === null, `the run marked the order ${after.deliveryStatus}`);

      // A second run the same day must not repeat either notice: the sweep runs
      // hourly and the digest is daily.
      await redis.del(CARD_LOCK);
      const again = await runJob("card");
      expect((again.result.details ?? {}).reminded === 0, `a second run the same day reminded ${again.result.details?.reminded} sellers again`);
      const sellerAfter = await find(prisma, "notifications", { receiverId: { $oid: sellerId } });
      expect(sellerAfter.length === sellerNotes.length, `the second run added ${sellerAfter.length - sellerNotes.length} more seller notices`);
    } finally {
      await redis.del(CARD_LOCK);
      await remove(prisma, "notifications", { $or: [{ receiverId: { $oid: sellerId } }, { receiverId: { $oid: adminId } }] });
      await remove(prisma, "orders", { _id: { $oid: orderId } });
      await remove(prisma, "shops", { _id: { $oid: shopId } });
      await remove(prisma, "users", { $or: [{ _id: { $oid: sellerId } }, { _id: { $oid: adminId } }] });
    }
  });
};
