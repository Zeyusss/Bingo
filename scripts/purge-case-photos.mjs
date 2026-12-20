// Deletes case photos that have outlived their purpose: first the ones past retention on a
// decided or closed case, then the objects no case row references at all.
//
// Case photos are uploaded to /case_photos before the case exists, stored private, and read
// through signed URLs minted per read. Two things were left behind when that shipped: the
// retention rule (CASE_PHOTO_RETENTION_DAYS, 120 days, the provider's own dispute window) had
// nothing enforcing it, and an upload whose case never came to exist, or whose delete failed,
// stayed in the folder forever.
//
//   node scripts/purge-case-photos.mjs            # dry run
//   node scripts/purge-case-photos.mjs --apply    # deletes
//
// Retention first, orphans second, and in one run: a photo deleted for age must not be
// reported as an orphan on the next pass, or a bug in the retention cut-off would be cleaned
// up quietly by the collector and never seen. The two lists are printed separately for that
// reason - they are two conditions, not one.
//
// Anything the listing could not match, and any delete that failed, is written to
// purge-case-photos.misses.json and left alone. A failed delete is a file that stays; the
// next run tries again.

import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import ImageKit from "imagekit";
import { planSweep, remainingPhotos } from "./lib/case-photo-sweep.js";

const apply = process.argv.includes("--apply");
// The same folder packages/libs/imagekit/case-photos.ts names. Kept as a literal because this
// script runs outside the TS build; the spec asserts the two agree.
const FOLDER = "/case_photos";
// CASE_PHOTO_RETENTION_DAYS. Same reason, same spec.
const RETENTION_DAYS = 120;

const prisma = new PrismaClient();
const imagekit = new ImageKit({
  publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
  privateKey: process.env.IMAGEKIT_SECRET_KEY,
  urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
});

const listFolder = async () => {
  const files = [];
  let skip = 0;
  for (;;) {
    const page = await imagekit.listFiles({ path: FOLDER, limit: 1000, skip });
    if (!page.length) break;
    files.push(...page);
    if (page.length < 1000) break;
    skip += page.length;
  }
  return files;
};

// Every case row, whatever its status: a photo referenced by a case that is still open is
// referenced, and the orphan pass must not take it. Only the fields the sweep reads.
//
// `orderId` rides this read for the dispute clock, and the disputes come with it: the retention
// window is the provider's dispute window, so a case whose order carries a live dispute is not a
// candidate and one whose dispute resolved after the decision is measured from the resolution.
// Without this the number's justification was unenforced - the cutoff ran from the decision while
// the provider's window runs from the payment.
const loadCases = async () => {
  const rows = await prisma.order_cases.findMany({
    select: { id: true, orderId: true, status: true, decidedAt: true, photos: true },
  });
  const orderIds = [...new Set(rows.map((row) => row.orderId).filter(Boolean).map(String))];
  if (orderIds.length === 0) return rows;
  const disputes = await prisma.chargeback_disputes.findMany({
    where: { orderId: { in: orderIds } },
    select: { orderId: true, state: true, openedAt: true, decidedAt: true },
  });
  const byOrder = new Map();
  for (const dispute of disputes) {
    const key = String(dispute.orderId);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(dispute);
  }
  return rows.map((row) => ({ ...row, disputes: byOrder.get(String(row.orderId)) ?? [] }));
};

const main = async () => {
  const now = new Date();
  const cases = await loadCases();
  const files = await listFolder();
  const plan = planSweep({ cases, files, now, retentionDays: RETENTION_DAYS });

  console.log(`Case rows: ${cases.length}. Files in ${FOLDER}: ${files.length}.`);
  console.log(`Retention cutoff: ${plan.cutoff.toISOString()} (${RETENTION_DAYS} days before this run).`);
  if (plan.undatedCases.length) {
    console.warn(
      `${plan.undatedCases.length} decided or closed case(s) carry photos but no decidedAt, so the sweep cannot date them and will not delete them: ` +
        plan.undatedCases.map((row) => row.caseId).join(", "),
    );
  }

  if (plan.heldCases.length) {
    console.log(
      `\nHeld by an open dispute: ${plan.heldCases.length} case(s) - the photos are the evidence the dispute is argued with, so they stay until it is decided: ` +
        plan.heldCases.map((row) => row.caseId).join(", "),
    );
  }

  console.log(`\nPast retention: ${plan.retention.length} photo(s)`);
  for (const photo of plan.retention) console.log(`  ${photo.caseId}  ${photo.fileId ?? "?"}  ${photo.path ?? "?"}  ${photo.reason}`);

  if (plan.tooNew.length) {
    console.log(`\nInside the grace period or undateable: ${plan.tooNew.length} file(s) left alone`);
    for (const file of plan.tooNew) console.log(`  ${file.fileId ?? "?"}  ${file.path ?? "?"}  ${file.reason}`);
  }

  console.log(`\nOrphans: ${plan.orphans.length} file(s)`);
  for (const file of plan.orphans) console.log(`  ${file.fileId ?? "?"}  ${file.path ?? "?"}  ${file.size ?? "?"} bytes`);

  const total = plan.retention.length + plan.orphans.length;
  if (!apply) {
    console.log(`\nDry run: nothing deleted. Re-run with --apply to delete these ${total} file(s).`);
    return;
  }

  const missed = [];
  let deleted = 0;
  const byCase = new Map(cases.map((row) => [row.id, row]));
  const deletedPerCase = new Map();
  for (const photo of plan.retention) {
    if (!photo.fileId) {
      missed.push({ caseId: photo.caseId, path: photo.path, reason: "retention: the row carries no fileId to delete" });
      continue;
    }
    try {
      await imagekit.deleteFile(photo.fileId);
      deleted += 1;
      const keys = deletedPerCase.get(photo.caseId) ?? [];
      keys.push(photo.fileId, photo.path);
      deletedPerCase.set(photo.caseId, keys);
    } catch (error) {
      missed.push({ caseId: photo.caseId, fileId: photo.fileId, path: photo.path, reason: `delete failed: ${error?.message ?? error}` });
    }
  }

  // Clear the deleted photos out of the rows that named them, in the same run. Without this
  // the sweep never converges - see remainingPhotos in lib/case-photo-sweep.js.
  let cleared = 0;
  for (const [caseId, keys] of deletedPerCase) {
    const row = byCase.get(caseId);
    const remaining = remainingPhotos(row?.photos, keys);
    try {
      await prisma.order_cases.update({ where: { id: caseId }, data: { photos: remaining } });
      cleared += 1;
    } catch (error) {
      missed.push({ caseId, reason: `the row still names a deleted photo: ${error?.message ?? error}` });
    }
  }
  for (const file of plan.orphans) {
    if (!file.fileId) {
      missed.push({ path: file.path, reason: "orphan: the listing carries no fileId to delete" });
      continue;
    }
    try {
      await imagekit.deleteFile(file.fileId);
      deleted += 1;
    } catch (error) {
      missed.push({ fileId: file.fileId, path: file.path, reason: `delete failed: ${error?.message ?? error}` });
    }
  }

  console.log(`\nDeleted ${deleted} of ${total} file(s). Cleared the deleted photos from ${cleared} case row(s).`);
  if (missed.length) {
    const report = "purge-case-photos.misses.json";
    writeFileSync(report, JSON.stringify(missed, null, 2));
    console.warn(`${missed.length} file(s) could not be deleted. See ${report} and remove them by hand.`);
  }
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
