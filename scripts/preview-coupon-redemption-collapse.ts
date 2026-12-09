#!/usr/bin/env -S npx ts-node
// What a boot would collapse, before a deploy runs one. Read-only.
//
// The boot's collapse is the only thing in this repo that removes redemption rows, and a deploy is
// a bad place to find out what it would remove. This asks the same function the boot asks -
// duplicateRedemptionKeys, the module's own export, same pipeline, same ordering - and prints what
// it found. It writes nothing: no archive insert, no delete, no counter. Safe against a database
// that matters.
//
// Usage (DATABASE_URL is read by the Prisma client, as every other script here does):
//
//   npx ts-node scripts/preview-coupon-redemption-collapse.ts
//
// Exit 0 means a boot would collapse nothing, 1 means it would remove rows and lists them, 2 means
// the collection could not be read. A non-zero answer is information, not a gate: nothing in the
// deploy branches on it.
import { PrismaClient } from "@prisma/client";
import { duplicateRedemptionKeys } from "../apps/order-service/src/utils/coupon-redemption-index";

const prisma = new PrismaClient();

const main = async (): Promise<number> => {
  const groups = await duplicateRedemptionKeys(prisma);
  if (groups.length === 0) {
    console.log("No key is held by more than one redemption row: a boot would collapse nothing.");
    return 0;
  }

  const extra = groups.reduce((sum, group) => sum + group.removeIds.length, 0);
  const coupons = new Set(groups.map((group) => group.key.slice(group.key.lastIndexOf("|c:") + 3)));
  console.log(
    `${groups.length} key(s) are held by more than one row: ${extra} row(s) would be removed, across ${coupons.size} coupon(s).`,
  );
  for (const group of groups) {
    // The kept row is the oldest under the same tie-break the boot uses: createdAt, then the
    // ObjectId, which is write order.
    console.log(`  ${group.key}`);
    console.log(`    keep ${group.keepId} (oldest), remove ${group.removeIds.join(", ")}`);
  }
  console.log("");
  console.log(
    "Nothing was changed. On a boot each removed row is archived in coupon_redemption_dedupe_records before it is deleted, and each coupon's usedCount is lowered to the rows that are left.",
  );
  return 1;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error((error as Error)?.message ?? error);
    await prisma.$disconnect();
    process.exit(2);
  });
