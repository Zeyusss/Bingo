// One order holds one open case: the partial unique index Prisma cannot declare, checked at boot.
//
// `order_cases.orderId` is indexed but not unique, and `helpRequestId` is unique per ask rather
// than per order, so the create in cases.ts is a read-then-create: it asks whether the order has an
// open case and then writes one. Two opens that both read "no open case" both reach the write, and
// the index is what refuses the second - the code says so itself, and its P2002 arm answers the
// losing request with the case that won rather than an error over a case the buyer already has.
//
// Without the index that arm never fires, and the damage is not a duplicate row: five reads ask for
// "this order's open case" with findFirst (cases.ts:163, :347, :937, :1067 and case-decision.ts:470)
// and each assumes one row, so the buyer's page, the reopen path and the decision path can each be
// looking at a different case on the same order.
//
// Prisma cannot declare a partial index, so `prisma db push` never creates this one and a script
// does: scripts/create-open-case-index.mjs. The shape comes from scripts/lib/index-definition.js,
// the same declaration that script builds from, so a check and a create cannot come to disagree
// about what the guard is.
import { sameIndex, OPEN_CASE_INDEX } from "../../../../scripts/lib/index-definition.js";
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

const COLLECTION = "order_cases";

/**
 * Throws unless `order_cases` carries the partial unique index on `orderId` over the open
 * statuses. Returns the name it found.
 */
export const assertOpenCaseIndex = async (prisma: RawClient): Promise<string> => {
  let answer: any;
  try {
    answer = await prisma.$runCommandRaw({ listIndexes: COLLECTION });
  } catch (error) {
    throw new Error(
      `order_cases cannot be listed (${(error as Error)?.message ?? error}). The one-open-case guard is an index this deploy creates; run \`node scripts/check-open-cases-per-order.mjs\`, then \`node scripts/create-open-case-index.mjs\`, before starting the service.`,
      { cause: error },
    );
  }
  const indexes = answer?.cursor?.firstBatch ?? [];
  const found = indexes.find((index: any) => sameIndex(index, OPEN_CASE_INDEX));
  if (!found) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `order_cases has no partial unique index on (orderId) over the open statuses - found ${names || "none"}. Without it one order can hold two open cases: the create reads "no open case" and two opens both get through, and the buyer's page, the reopen path and the decision path each ask for "this order's open case" and can each land on a different one. Run \`node scripts/check-open-cases-per-order.mjs\` first - it lists the orders that already hold more than one, and the index cannot build over one (the create refuses with E11000) - then \`node scripts/create-open-case-index.mjs\`.`,
    );
  }
  return String(found.name ?? "");
};
