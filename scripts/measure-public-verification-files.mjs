// MEASUREMENT ONLY. This script reads. It deletes nothing, writes no row, and
// changes no file. Its whole job is to answer two questions with evidence:
//
//   1. how many sellers still hold a public verification document, and who they
//      are, and
//   2. whether each of those stored URLs still resolves - 200 means the file is
//      still readable by anyone with the link, 401/403 means it is private now,
//      404 means it is gone.
//
// Before documents were uploaded as private files, each upload wrote a public
// ImageKit URL into the seller row. Those URLs have no expiry. The app cannot
// re-sign them either: signedVerificationUrl only signs a stored path that
// starts with "/", so a row holding an absolute URL yields no document at all -
// the same rows are both a leak and a support hole.
//
//   DATABASE_URL=... node scripts/measure-public-verification-files.mjs
//
// Read-only. The script that removes those files is
// scripts/purge-public-verification-files.mjs and it is not run from here.

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const DOCUMENTS = [
  { field: "idFrontImage", type: "idFront" },
  { field: "idBackImage", type: "idBack" },
  { field: "personalImage", type: "personal" },
  { field: "contractSignedImage", type: "contract" },
];

// A private file is stored as its path ("/seller_verification/..."). Anything
// that starts with http is the old public URL.
const isPublicUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);

/** What the URL answers now. A network failure is reported as such, not as dead. */
const probe = async (url) => {
  const ask = async (method) => {
    const res = await fetch(url, { method, redirect: "follow" });
    // Some CDNs answer HEAD with 405 and a GET with the real status.
    return res.status;
  };
  try {
    let status = await ask("HEAD");
    if (status === 405 || status === 501) status = await ask("GET");
    return { status, verdict: status === 200 ? "STILL PUBLIC" : status === 401 || status === 403 ? "private now" : status === 404 ? "gone" : `answered ${status}` };
  } catch (error) {
    return { status: null, verdict: `could not reach: ${error?.message ?? error}` };
  }
};

const main = async () => {
  console.log("Measurement only: nothing is deleted, no row is written.");
  console.log(
    "Legend: 200 STILL PUBLIC - the request follows redirects, so a URL that redirects " +
      "to a login or an error page can also answer 200; 401/403 private now; 404 gone; " +
      "any other status is printed as it answered.",
  );
  console.log("");

  const sellers = await prisma.sellers.findMany({
    select: {
      id: true,
      createdAt: true,
      idFrontImage: true,
      idBackImage: true,
      personalImage: true,
      contractSignedImage: true,
    },
  });

  const affected = [];
  for (const seller of sellers) {
    const documents = DOCUMENTS.filter((doc) => isPublicUrl(seller[doc.field]));
    if (documents.length) affected.push({ seller, documents });
  }

  console.log(`Sellers holding a public verification document: ${affected.length}`);
  console.log(`Verification documents still held as a public URL: ${affected.reduce((n, a) => n + a.documents.length, 0)}`);
  console.log("");

  let stillPublic = 0;
  let dead = 0;
  let unknown = 0;

  for (const { seller, documents } of affected) {
    console.log(`${seller.id}  created ${seller.createdAt?.toISOString?.() ?? "unknown"}  ${documents.map((d) => d.type).join(", ")}`);
    for (const doc of documents) {
      const { status, verdict } = await probe(seller[doc.field]);
      if (status === 200) stillPublic += 1;
      else if (status === 401 || status === 403 || status === 404) dead += 1;
      else unknown += 1;
      console.log(`  ${doc.type}: ${status ?? "-"} ${verdict}`);
    }
  }

  console.log("");
  console.log(`Still public: ${stillPublic}   Dead or private: ${dead}   Could not tell: ${unknown}`);
  if (affected.length === 0) {
    console.log("No seller row holds a public URL: nothing to close on this evidence.");
  }
  console.log("\nA 200 means the link still serves something - check the URL by hand if it matters before anything is deleted.");
  console.log("Measurement only: nothing was deleted and no row was written.");
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
