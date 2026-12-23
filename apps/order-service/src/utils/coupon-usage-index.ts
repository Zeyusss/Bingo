// The per-user coupon limit is held by one unique index and nothing else.
//
// The allowance document per (coupon, buyer) is what the limit is decided on,
// and its unique key is what decides between two checkouts that both found no
// document. Without the index each of them inserts its own and every one of them
// is allowed: the limit fails open, silently, on a deploy that generated the
// Prisma client but never ran `prisma db push`. A service that looks healthy
// while it discounts the same one-per-buyer code three times is the worst of both
// worlds, so the index is checked as the service starts and a missing one stops
// it.

import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

// Matched by shape, not by name: what the limit needs is a unique key on these
// two fields, whatever `db push` or a person happened to call it.
const isUniqueOnCouponAndBuyer = (index: any) =>
  index?.unique === true &&
  index?.key?.couponId === 1 &&
  index?.key?.userId === 1;

/**
 * Throws when `coupon_user_usage` is missing or has no unique key on
 * (couponId, userId). Returns the name of the index that holds the limit.
 */
export const assertCouponUsageIndex = async (
  prisma: RawClient,
): Promise<string> => {
  let batch: any[] = [];
  try {
    const answer: any = await prisma.$runCommandRaw({
      listIndexes: "coupon_user_usage",
    });
    batch = answer?.cursor?.firstBatch ?? [];
  } catch (error) {
    throw new Error(
      `coupon_user_usage cannot be listed (${(error as Error)?.message ?? error}). The per-user coupon limit needs the collection and its unique index; run \`npx prisma db push\` before starting the service.`,
      { cause: error },
    );
  }
  const found = batch.find(isUniqueOnCouponAndBuyer);
  if (!found) {
    const names = batch.map((index) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `coupon_user_usage has no unique index on (couponId, userId) - found ${names || "none"}. The per-user coupon limit fails open without it: two checkouts of one buyer each insert their own document and both keep the discount. Run \`npx prisma db push\` before starting the service.`,
    );
  }
  return String(found.name ?? "");
};
