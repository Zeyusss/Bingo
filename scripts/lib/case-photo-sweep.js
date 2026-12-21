// Which case photos a sweep may delete, and why each one is on the list.
//
// Two different questions live here and they are kept apart on purpose:
//
// - RETENTION. A case that has been decided or closed for longer than the retention window
//   has no reader left: the decision is made, the dispute window the number was chosen for
//   has passed, and the photo is a picture of someone's damaged goods with nothing behind it.
//   Except when that is not true: a chargeback is the one reader that can arrive after the
//   window, and it is opened against the order's payment rather than the case, so the clock
//   this rule reads says nothing about it. A case whose order has a dispute still open is
//   held and reported, not deleted - see `heldByDispute`.
//   The clock is `decidedAt`, which every decision writes - `case-decision.ts` sets it on the
//   same write as the status, auto-decisions included, and `order-expiry-escalation.ts` does
//   the same - and `closed` is only reachable from `decided` in the status machine, so a
//   closed case carries it too.
// - ORPHANS. An object in the folder that no case row references at all. Every refusal after
//   an upload used to leave one behind permanently, and a delete that failed was logged and
//   never retried.
//
// Retention runs first. Reversed, a photo deleted for age would look like an orphan on the
// next pass and the collector would take the credit for it - and a bug in the retention
// cut-off would be invisible, because the collector would quietly clean up after it.
//
// Nothing here deletes anything. It answers "what would go, and under which rule", so the
// CLI can run dry by default and so a spec can prove both conditions without a bucket.

/** A photo as a case row stores it: `[{ fileId, path }]` in `order_cases.photos`. */
const storedPhotos = (row) => {
  const raw = row?.photos;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((photo) => photo && typeof photo === "object")
    .map((photo) => ({
      fileId: typeof photo.fileId === "string" ? photo.fileId : null,
      path: typeof photo.path === "string" ? photo.path : null,
    }))
    .filter((photo) => photo.fileId || photo.path);
};

/** The statuses whose photos the retention rule may take. */
const SETTLED_STATUSES = ["decided", "closed"];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * How long an unreferenced object is left alone.
 *
 * A case photo is uploaded before the case exists, so for the length of a form there is a
 * file in the folder that no row points at yet. A day is far longer than any upload-to-create
 * window and costs only a day on a file that was already stranded.
 */
const ORPHAN_MIN_AGE_HOURS = 24;

/**
 * Whether a live chargeback holds this case's photos.
 *
 * The retention window is the provider's dispute window, and it is measured from the case's
 * `decidedAt` - but a chargeback is opened against the order's payment, not against the case,
 * and it can arrive after that window closes. Deleting the photo then destroys the evidence a
 * person needs to answer the bank, and no copy exists anywhere else: the file is private and
 * the row is the only thing that names it. So the sweep reads the disputes and holds the case
 * while one is open, whatever the clock says. `chargeback_disputes.state` is the provider's
 * own word for it - open, won, lost, closed_other - and only `open` is a question still being
 * asked.
 */
const heldByDispute = (row, heldOrderIds) =>
  Boolean(row?.orderId) && Boolean(heldOrderIds && heldOrderIds.has(row.orderId));

/**
 * Photos of cases decided or closed longer ago than `retentionDays`.
 *
 * A case with no `decidedAt` is never a candidate. That is the safe direction: a row the
 * sweep cannot date is a row it does not delete, and the count of them is reported so the
 * gap is visible rather than silent. A case whose order carries an open chargeback is the
 * same shape of refusal, for the same reason - it is reported rather than skipped, so the
 * hold is visible in the run's output instead of looking like a case that was never old
 * enough to delete.
 */
const retentionCandidates = (cases, now, retentionDays, heldOrderIds = new Set()) => {
  const cutoff = new Date(now.getTime() - retentionDays * MS_PER_DAY);
  const picked = [];
  const undated = [];
  const held = [];
  for (const row of cases) {
    if (!SETTLED_STATUSES.includes(row?.status)) continue;
    const photos = storedPhotos(row);
    if (photos.length === 0) continue;
    const decidedAt = row?.decidedAt ? new Date(row.decidedAt) : null;
    if (!decidedAt || Number.isNaN(decidedAt.getTime())) {
      undated.push({ caseId: row.id, photos: photos.length });
      continue;
    }
    if (decidedAt > cutoff) continue;
    if (heldByDispute(row, heldOrderIds)) {
      held.push({
        caseId: row.id,
        orderId: row.orderId,
        photos: photos.length,
        decidedAt: decidedAt.toISOString(),
        reason: `decided ${decidedAt.toISOString()}, past ${retentionDays} days, but a chargeback on order ${row.orderId} is still open`,
      });
      continue;
    }
    for (const photo of photos) {
      picked.push({ caseId: row.id, ...photo, reason: `decided ${decidedAt.toISOString()}, past ${retentionDays} days` });
    }
  }
  return { photos: picked, undatedCases: undated, heldCases: held, cutoff };
};

/** Every fileId and path any case row still references, whatever its status. */
const referencedPhotos = (cases) => {
  const fileIds = new Set();
  const paths = new Set();
  for (const row of cases) {
    for (const photo of storedPhotos(row)) {
      if (photo.fileId) fileIds.add(photo.fileId);
      if (photo.path) paths.add(photo.path);
    }
  }
  return { fileIds, paths };
};

/**
 * Files in the folder that nothing points at.
 *
 * A file is a candidate only when neither its id nor its path is referenced. The listing is
 * keyed by both because a case row carries both: a row written before a file was renamed
 * still names the old path, and matching on the id alone would delete a file a reader can
 * still be shown.
 */
const orphanCandidates = (files, referenced, now, minimumAgeHours = ORPHAN_MIN_AGE_HOURS) => {
  const cutoff = new Date(now.getTime() - minimumAgeHours * 60 * 60 * 1000);
  const orphans = [];
  const tooNew = [];
  for (const file of files) {
    const id = file?.fileId ?? null;
    const path = file?.filePath ?? file?.path ?? null;
    if (id && referenced.fileIds.has(id)) continue;
    if (path && referenced.paths.has(path)) continue;
    // A photo goes up before its case exists - the upload route says so, because a case
    // cannot be created with a photo it does not have yet. In that window the file is in the
    // folder with no row pointing at it, which is exactly this rule. Deleting it would take
    // the evidence out from under a case that is still being written, so an object younger
    // than the grace period is left alone however unreferenced it looks.
    const createdAt = file?.createdAt ? new Date(file.createdAt) : null;
    if (!createdAt || Number.isNaN(createdAt.getTime())) {
      tooNew.push({ fileId: id, path, reason: "the listing carries no createdAt, so its age cannot be established" });
      continue;
    }
    if (createdAt > cutoff) {
      tooNew.push({ fileId: id, path, reason: `created ${createdAt.toISOString()}, inside the ${minimumAgeHours}h grace period` });
      continue;
    }
    orphans.push({ fileId: id, path, size: file?.size ?? null, createdAt: createdAt.toISOString(), reason: "no case row references it" });
  }
  return { orphans, tooNew, cutoff };
};

/**
 * The whole plan for one run: retention first, then orphans over what the folder holds now.
 *
 * `files` is the folder listing. A retention photo is also removed from the referenced set
 * before the orphan pass, so a file that only an expired case referenced is reported once,
 * under retention, rather than twice.
 */
const planSweep = ({ cases, files, now, retentionDays, heldOrderIds = new Set() }) => {
  const retention = retentionCandidates(cases, now, retentionDays, heldOrderIds);
  const referenced = referencedPhotos(cases);

  // A photo already on the retention list is reported once, under retention. It is still
  // referenced by the row that is about to go, so the orphan pass would not pick it up
  // anyway - this filter is what keeps that true if the reference read ever changes.
  const expiring = new Set(retention.photos.map((photo) => photo.fileId).filter(Boolean));
  const expiringPaths = new Set(retention.photos.map((photo) => photo.path).filter(Boolean));
  const orphanPass = orphanCandidates(files, referenced, now);
  const orphans = orphanPass.orphans.filter(
    (file) => !(file.fileId && expiring.has(file.fileId)) && !(file.path && expiringPaths.has(file.path)),
  );
  return {
    retention: retention.photos,
    undatedCases: retention.undatedCases,
    heldCases: retention.heldCases,
    cutoff: retention.cutoff,
    orphans,
    tooNew: orphanPass.tooNew,
  };
};

/**
 * The photos a case row should keep once some of them were deleted.
 *
 * The retention pass has to clear the row in the same run it deletes the object. Without it
 * the sweep never converges: the next run plans the same photo again, `deleteFile` throws
 * because the object is gone, and the run reports a miss forever while the row still names a
 * file that no longer exists - so the case page signs a URL for nothing and the buyer sees a
 * broken photo, from the sweep meant to tidy up.
 */
const remainingPhotos = (photos, deletedKeys) => {
  const keys = new Set(deletedKeys.filter(Boolean));
  return storedPhotos({ photos }).filter((photo) => !keys.has(photo.fileId) && !keys.has(photo.path));
};

module.exports = {
  CASE_PHOTO_SWEEP_STATUSES: SETTLED_STATUSES,
  heldByDispute,
  storedPhotos,
  retentionCandidates,
  referencedPhotos,
  orphanCandidates,
  planSweep,
  remainingPhotos,
  ORPHAN_MIN_AGE_HOURS,
};
