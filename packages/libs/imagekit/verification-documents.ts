// A verification document the seller has to upload again, because the file
// behind it was removed (see scripts/purge-public-verification-files.mjs).
// The review screen says so instead of rendering an empty box, and the seller
// is told what to do.
export const missingVerificationDocuments = (seller: {
  idFrontImage?: string | null;
  idBackImage?: string | null;
  personalImage?: string | null;
  contractSignedImage?: string | null;
}): string[] => {
  const missing: string[] = [];
  if (!seller.idFrontImage) missing.push("idFront");
  if (!seller.idBackImage) missing.push("idBack");
  if (!seller.personalImage) missing.push("personal");
  if (!seller.contractSignedImage) missing.push("contract");
  return missing;
};
