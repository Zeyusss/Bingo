// The client is built on first use rather than at import: it refuses to construct without
// its keys, and every service that loads this module (or the controllers barrel above it)
// would otherwise need the image service configured just to read a case. The work that
// needs it - an upload, a signed URL - is the only place it is asked for.
const imageKitClient = () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { imagekit } = require("@packages/libs/imagekit");
  return imagekit;
};

/**
 * A buyer's photo of what went wrong is evidence in a case, so it is stored private and
 * read the same way a seller's verification document is: the plain URL answers 401, and
 * whoever is allowed to look gets a signed URL minted at read time, so a link pasted into
 * a chat dies in minutes instead of working forever.
 *
 * Who is allowed: the buyer who opened the case, the seller the case is against, and an
 * admin. The seller is on that list deliberately - the case page asks them to answer about
 * the item, and asking someone to answer about damage they cannot see is a notice that
 * cannot be acted on. That is not the same thing as the case's event log, which is the
 * operator's notebook about the money and stays out of a seller's copy.
 */
export const CASE_PHOTO_FOLDER = "/case_photos";

/**
 * How long a signed case-photo URL stays valid. Short on purpose: an evidence photo is
 * opened to look at it, not to share it, and a URL that outlives the look is a leak with a
 * delay on it. Ten minutes is the verification-document figure, for the same reason.
 */
export const CASE_PHOTO_URL_TTL_SECONDS = 10 * 60;

/**
 * The retention the case-photo sweep holds a photo to.
 *
 * `apps/order-service/src/utils/case-photo-sweep-run.ts` enforces it: it takes the photos of a
 * case that has been decided or closed for longer than this, clears them out of the row in the
 * same run, and then collects the objects in the folder that no row references at all. The run
 * reads this constant rather than repeating it, so a change here reaches the sweep, and
 * `tests/unit/case-photo-sweep.spec.ts` asserts the plan applies it - a change that the plan
 * stops honouring is a red test rather than a policy that quietly stops applying.
 *
 * The shape it follows is the one the repo already had twice:
 * scripts/purge-unreferenced-blog-images.mjs lists the ImageKit /blogs folder, collects
 * every path a live row still references, deletes the files nothing points at, runs dry
 * unless given --apply and writes its misses to JSON;
 * scripts/purge-public-verification-files.mjs is the same script for the verification
 * folder. A /case_photos collector is that script with a different folder and a different
 * row read - the folder here, and the fileIds and paths a live order_cases row still
 * carries.
 *
 * The number is 120 days because a photo is evidence, and deleting it the moment the case
 * is decided destroys the record of why the decision was made - a chargeback or a dispute
 * can arrive months later and the answer is in that photo. Keeping it forever means the
 * marketplace holds pictures of people's damaged goods with no purpose behind it. 120 days
 * is the provider's own dispute window, so the photo outlives every path that can still
 * ask a question about it and nothing after that. The signed URL's ten minutes is far
 * shorter, so an expired link never outlives the evidence.
 *
 * The sweep is a script rather than a step inside the decision, on purpose: a decision that
 * failed to delete would leave the photo readable, and a sweep that runs late leaves it
 * readable a few days longer - both are the safe direction, and neither blocks a decision.
 * One reader outlives the window: a chargeback is opened against the order's payment, not the
 * case, so it can arrive after `decidedAt + 120d`. The sweep reads `chargeback_disputes` and
 * holds a case while one is open.
 */
export const CASE_PHOTO_RETENTION_DAYS = 120;

export type StoredCasePhoto = { fileId: string; path: string };

/** A stored path, or nothing. Only paths this app wrote can be signed. */
export const isStoredCasePhotoPath = (path: unknown): path is string =>
  typeof path === "string" && path.startsWith(`${CASE_PHOTO_FOLDER}/`);

/** One reader's view of a photo: no fileId, and a URL that expires. */
export const signedCasePhotoUrl = (path: string | null | undefined): string | undefined => {
  if (!isStoredCasePhotoPath(path)) return undefined;
  try {
    return imageKitClient().url({ path, signed: true, expireSeconds: CASE_PHOTO_URL_TTL_SECONDS });
  } catch {
    return undefined;
  }
};

/**
 * Store one photo, private, under the case folder. `file` is a data URL or base64 payload,
 * the same shape the admin sliders upload takes.
 */
export const uploadCasePhoto = async (file: string, fileName: string): Promise<StoredCasePhoto> => {
  const baseName = (fileName || `case_photo_${Date.now()}`)
    .replace(/[^a-zA-Z0-9.\-_]/g, "_")
    .replace(/\.[^.]+$/, "");
  const uploaded = await imageKitClient().upload({
    file,
    fileName: `${baseName}.webp`,
    folder: CASE_PHOTO_FOLDER,
    isPrivateFile: true,
  });
  return { fileId: uploaded.fileId, path: uploaded.filePath };
};

/**
 * Remove one photo. Best effort: a file that is already gone must not stop a case being
 * opened or a retention sweep finishing, and the caller logs what it could not remove.
 *
 * It says which of the two happened rather than swallowing the difference, because the
 * caller is the only place that knows what the file was for: true when the file is gone or
 * there was nothing to remove, false when the provider refused. The caller does the
 * logging; this returns the answer it logs.
 */
export const deleteCasePhoto = async (fileId: string | null | undefined): Promise<boolean> => {
  if (!fileId) return true;
  try {
    await imageKitClient().deleteFile(fileId);
    return true;
  } catch {
    // A missing file is not an error here; the caller decides what a refusal means.
    return false;
  }
};
