import { imagekit } from "@packages/libs/imagekit";

// How long a signed verification URL stays valid. Long enough for an admin to
// open the document and zoom in, short enough that a URL copied out of the
// dashboard stops working the same day.
export const VERIFICATION_URL_TTL_SECONDS = 10 * 60;

export const VERIFICATION_FOLDER = "/seller_verification";

/**
 * A verification document is private: it is stored with isPrivateFile and its
 * plain URL answers 401. Whoever is allowed to look at it gets a signed URL
 * minted at read time, so the link expires and cannot be passed around.
 *
 * `path` is the stored filePath (/seller_verification/...). A row that still
 * holds an old public URL yields undefined: those files are not signed, and
 * handing the raw URL back would be the leak this replaced.
 */
export const signedVerificationUrl = (
  path: string | null | undefined,
): string | undefined => {
  if (!path) return undefined;
  if (!path.startsWith("/")) return undefined;
  try {
    return imagekit.url({
      path,
      signed: true,
      expireSeconds: VERIFICATION_URL_TTL_SECONDS,
    });
  } catch {
    return undefined;
  }
};

/**
 * Delete one stored document. Best effort: a missing file must not stop a
 * re-upload or a retirement, and the caller logs what it could not remove.
 */
export const deleteVerificationFile = async (
  fileId: string | null | undefined,
): Promise<boolean> => {
  if (!fileId) return false;
  try {
    await imagekit.deleteFile(fileId);
    return true;
  } catch {
    return false;
  }
};
