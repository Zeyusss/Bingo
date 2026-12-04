// Removes the public copies of seller verification documents.
//
// Before documents were uploaded as private files, each upload wrote a public
// ImageKit URL into the seller row and kept no fileId, so the file could never
// be deleted. This finds those rows, deletes the files behind them, and nulls
// the document fields so the seller sees "upload this again" instead of a
// broken link.
//
//   node scripts/purge-public-verification-files.mjs            # dry run
//   node scripts/purge-public-verification-files.mjs --apply    # deletes
//
// Run the dry run first and look at the seller ids it prints. If they are real
// sellers rather than test accounts, stop: deleting costs them a re-upload,
// and re-uploading privately is a decision for a human.

import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import ImageKit from "imagekit";

const apply = process.argv.includes("--apply");

const prisma = new PrismaClient();
const imagekit = new ImageKit({
  publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
  privateKey: process.env.IMAGEKIT_SECRET_KEY,
  urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
});

const DOCUMENTS = [
  { field: "idFrontImage", fileIdField: "idFrontFileId", type: "idFront" },
  { field: "idBackImage", fileIdField: "idBackFileId", type: "idBack" },
  { field: "personalImage", fileIdField: "personalFileId", type: "personal" },
  { field: "contractSignedImage", fileIdField: "contractFileId", type: "contract" },
];

// A private file is stored as its path ("/seller_verification/..."). Anything
// that starts with http is the old public URL this script exists to remove.
const isPublicUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);

// The URL carries the path the file lives at, so the fileId can be looked up in
// the folder listing without trusting anything else about the URL.
const pathFromUrl = (url) => {
  try {
    const path = new URL(url).pathname;
    const at = path.indexOf("/seller_verification/");
    return at === -1 ? null : path.slice(at);
  } catch {
    return null;
  }
};

const listFolder = async () => {
  const byPath = new Map();
  let skip = 0;
  for (;;) {
    const page = await imagekit.listFiles({ path: "/seller_verification", limit: 1000, skip });
    if (!page.length) break;
    for (const file of page) byPath.set(file.filePath, file.fileId);
    if (page.length < 1000) break;
    skip += page.length;
  }
  return byPath;
};

const main = async () => {
  const sellers = await prisma.sellers.findMany({
    select: {
      id: true,
      createdAt: true,
      idFrontImage: true,
      idBackImage: true,
      personalImage: true,
      contractSignedImage: true,
      idFrontFileId: true,
      idBackFileId: true,
      personalFileId: true,
      contractFileId: true,
    },
  });

  const affected = [];
  for (const seller of sellers) {
    const documents = DOCUMENTS.filter((doc) => isPublicUrl(seller[doc.field]));
    if (documents.length) affected.push({ seller, documents });
  }

  console.log(`Sellers holding a public verification document: ${affected.length}`);
  for (const { seller, documents } of affected) {
    console.log(
      `  ${seller.id}  created ${seller.createdAt?.toISOString?.() ?? "unknown"}  ${documents
        .map((doc) => doc.type)
        .join(", ")}`,
    );
  }

  if (!apply) {
    console.log("\nDry run: nothing deleted. Re-run with --apply to delete these files.");
    return;
  }

  const filesByPath = await listFolder();
  let deleted = 0;
  let clearedDocuments = 0;
  const missed = [];

  for (const { seller, documents } of affected) {
    const data = {};
    let cleared = false;
    for (const doc of documents) {
      const path = pathFromUrl(seller[doc.field]);
      const fileId = path ? filesByPath.get(path) : null;
      if (!fileId) {
        // A miss usually means the listing did not match (an encoded path, or a
        // file outside the folder), not that the file is gone. The row is the
        // only record of the URL, so it is left alone and reported: nulling it
        // here would leave a public copy of an ID that no later pass can find.
        missed.push({ sellerId: seller.id, type: doc.type, url: seller[doc.field], reason: "no file in the folder listing" });
        continue;
      }
      try {
        await imagekit.deleteFile(fileId);
        deleted += 1;
      } catch (error) {
        missed.push({ sellerId: seller.id, type: doc.type, url: seller[doc.field], reason: `delete failed: ${error?.message ?? error}` });
        continue;
      }
      data[doc.field] = null;
      data[doc.fileIdField] = null;
      cleared = true;
      clearedDocuments += 1;
    }
    if (cleared) await prisma.sellers.update({ where: { id: seller.id }, data });
  }

  // Count documents, not sellers: a seller with one cleared and one missed
  // document has not been fully cleared, and this number is what an operator
  // reads to confirm the run did its job.
  const totalDocuments = affected.reduce((sum, entry) => sum + entry.documents.length, 0);
  console.log(`\nDeleted ${deleted} file(s). Documents cleared: ${clearedDocuments} of ${totalDocuments}.`);
  if (missed.length) {
    const report = "purge-public-verification-files.misses.json";
    writeFileSync(report, JSON.stringify(missed, null, 2));
    console.warn(`${missed.length} document(s) could not be removed; their rows were left untouched. See ${report} and delete them by hand.`);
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
