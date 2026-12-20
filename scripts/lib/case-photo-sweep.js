// Which case photos a sweep may delete, and why each one is on the list.
//
// Two different questions live here and they are kept apart on purpose:
//
// - RETENTION. A case that has been decided or closed for longer than the retention window
//   has no reader left: the decision is made, the dispute window the number was chosen for
//   has passed, and the photo is a picture of someone's damaged goods with nothing behind it.
//   The clock is `decidedAt`, which every decision writes - `case-decision.ts` sets it on the
//   same write as the status, auto-decisions included, and `order-expiry-escalation.ts` does
//   the same - and `closed` is only reachable from `decided` in the status machine, so a
//   closed case carries it too.
//
//   The dispute window is the number's whole justification, and until now nothing read it: the
//   cutoff ran from the decision while the provider's window runs from the payment, so a case
//   decided early in an order's life reached decidedAt + 120d while a chargeback on that payment
//   could still open. A case whose order carries a dispute is therefore held while that dispute is
//   live, and measured from the dispute's decision rather than from the case's when the dispute
//   resolved later - which is what the window was chosen for in the first place. The arm is
//   unexercised in production (no case row carries photos, and the folder has never held an
//   object), so this is a rule that would not have noticed rather than one that has failed.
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

/** A dispute the bank has not decided yet. `won`, `lost` and `closed_other` are all resolved. */
const LIVE_DISPUTE_STATES = new Set(["open"]);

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
 * Photos of cases decided or closed longer ago than `retentionDays`.
 *
 * A case with no `decidedAt` is never a candidate. That is the safe direction: a row the
 * sweep cannot date is a row it does not delete, and the count of them is reported so the
 * gap is visible rather than silent.
 */
/**
 * The dispute clock for one case row, from the disputes its order carries.
 *
 * `chargeback_disputes.state` is `open` while the bank is deciding and `won`, `lost` or
 * `closed_other` once it has. A live dispute holds the photos whatever the case's own age: the
 * evidence a dispute is argued with is exactly what this sweep deletes. A resolved one moves the
 * clock to the latest decision among them, because the window the retention number was chosen for
 * starts when the dispute ends, not when the case did.
 */
const disputeClock = (row) => {
  const disputes = Array.isArray(row?.disputes)
    ? row.disputes.filter((entry) => entry && typeof entry === "object")
    : [];
  if (disputes.length === 0) return { live: false, resolvedAt: null, states: [] };
  const states = disputes.map((entry) => String(entry.state ?? "").trim()).filter(Boolean);
  if (states.some((state) => LIVE_DISPUTE_STATES.has(state))) {
    return { live: true, resolvedAt: null, states };
  }
  const decided = disputes
    .map((entry) => (entry.decidedAt ? new Date(entry.decidedAt) : null))
    .filter((date) => date && !Number.isNaN(date.getTime()));
  const resolvedAt = decided.length
    ? new Date(Math.max(...decided.map((date) => date.getTime())))
    : null;
  return { live: false, resolvedAt, states };
};

const retentionCandidates = (cases, now, retentionDays) => {
  const cutoff = new Date(now.getTime() - retentionDays * MS_PER_DAY);
  const picked = [];
  const undated = [];
  const held = [];
  for (const row of cases) {
    if (!SETTLED_STATUSES.includes(row?.status)) continue;
    const photos = storedPhotos(row);
    if (photos.length === 0) continue;
    const dispute = disputeClock(row);
    if (dispute.live) {
      // Not a candidate and not an error: the photos are the evidence the open dispute is argued
      // with, and the window has not started. Reported so a run says why a settled case stayed.
      held.push({
        caseId: row.id,
        photos: photos.length,
        states: dispute.states,
        reason: "a chargeback dispute on this order is still open, so the window this rule exists for has not started",
      });
      continue;
    }
    const decidedAt = row?.decidedAt ? new Date(row.decidedAt) : null;
    const decided = decidedAt && !Number.isNaN(decidedAt.getTime()) ? decidedAt : null;
    // The later of the two clocks. A dispute that resolved after the case did is the one the
    // provider's window runs from; a case decided after its dispute already closed keeps its own
    // decision, because the evidence is no more live than the case is.
    const clock = dispute.resolvedAt && (!decided || dispute.resolvedAt > decided) ? dispute.resolvedAt : decided;
    if (!clock) {
      undated.push({ caseId: row.id, photos: photos.length });
      continue;
    }
    if (clock > cutoff) continue;
    for (const photo of photos) {
      picked.push({
        caseId: row.id,
        ...photo,
        reason:
          clock === dispute.resolvedAt
            ? `dispute decided ${clock.toISOString()}, past ${retentionDays} days`
            : `decided ${clock.toISOString()}, past ${retentionDays} days`,
      });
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
const planSweep = ({ cases, files, now, retentionDays }) => {
  const retention = retentionCandidates(cases, now, retentionDays);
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
  storedPhotos,
  retentionCandidates,
  referencedPhotos,
  orphanCandidates,
  planSweep,
  remainingPhotos,
  disputeClock,
  ORPHAN_MIN_AGE_HOURS,
  LIVE_DISPUTE_STATES,
};
