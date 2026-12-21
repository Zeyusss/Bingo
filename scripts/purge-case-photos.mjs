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
// The three states that are an ANSWER to a dispute. `apps/order-service/src/utils/chargeback-writes-sweep.ts`
// declares the same list and selects on it; this script runs outside the TS build, so it is a literal
// here and the spec asserts the two agree.
//
// The hold is `notIn` this list rather than `state: "open"`, and that direction is the point: a row
// holding a state this tree does not write - a backfill, a hand fix, a future arm - is not an answer,
// so it holds the photos. A wrongly held photo is recoverable; a wrongly deleted one is not.
const DISPUTE_DECIDED_STATES = ["won", "lost", "closed_other"];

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
const loadCases = () =>
  prisma.order_cases.findMany({ select: { id: true, orderId: true, status: true, decidedAt: true, photos: true } });

// Every order with a dispute the provider still has open. A chargeback is opened against the
// order's payment rather than against the case, so it can arrive after the case was decided -
// which is the one reader the retention window does not account for. Only `open` is a question
// still being asked; `won`, `lost` and `closed_other` are answers.
const loadOpenDisputeOrderIds = async () => {
  const rows = await prisma.chargeback_disputes.findMany({
    where: { state: { notIn: DISPUTE_DECIDED_STATES } },
    select: { orderId: true },
  });
  return new Set(rows.map((row) => row.orderId).filter(Boolean));
};

const main = async () => {
  const now = new Date();
  const cases = await loadCases();
  const files = await listFolder();
  const heldOrderIds = await loadOpenDisputeOrderIds();
  const plan = planSweep({ cases, files, now, retentionDays: RETENTION_DAYS, heldOrderIds });

  console.log(`Case rows: ${cases.length}. Files in ${FOLDER}: ${files.length}.`);
  console.log(`Retention cutoff: ${plan.cutoff.toISOString()} (${RETENTION_DAYS} days before this run).`);
  if (plan.undatedCases.length) {
    console.warn(
      `${plan.undatedCases.length} decided or closed case(s) carry photos but no decidedAt, so the sweep cannot date them and will not delete them: ` +
        plan.undatedCases.map((row) => row.caseId).join(", "),
    );
  }

  console.log(`\nPast retention: ${plan.retention.length} photo(s)`);
  for (const photo of plan.retention) console.log(`  ${photo.caseId}  ${photo.fileId ?? "?"}  ${photo.path ?? "?"}  ${photo.reason}`);

  if (plan.heldCases.length) {
    // Held rather than skipped: a case this old would have been deleted, and the reason it was
    // not is a dispute that is still open. Printed so the hold is visible in the run's output.
    console.log(`\nHeld by an open chargeback: ${plan.heldCases.length} case(s), ${plan.heldCases.reduce((n, row) => n + row.photos, 0)} photo(s) left in place`);
    for (const row of plan.heldCases) console.log(`  ${row.caseId}  order ${row.orderId}  ${row.photos} photo(s)  ${row.reason}`);
  }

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

  // The held count belongs in the totals line, not only in its own section: a run that holds forty
  // cases and deletes two must not read as a two-file run at the top.
  const held = plan.heldCases.length;
  console.log(
    `\nDeleted ${deleted} of ${total} file(s). Cleared the deleted photos from ${cleared} case row(s). ` +
      `Held by an open chargeback: ${held} case(s), ${plan.heldCases.reduce((n, row) => n + row.photos, 0)} photo(s).`,
  );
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
