// One account per address: the sparse unique index Prisma cannot declare, checked at boot.
//
// `users.emailNormalised` and `sellers.emailNormalised` hold the address trimmed and lowercased,
// and every identity lookup asks for an equality on that value (packages/utils/email.ts). `email`
// is unique per exact string, so "Zeyad@Example.com" and "zeyad@example.com" are two rows the index
// on `email` is happy with - and registration is a read-then-create in both halves
// (user-auth.ts, seller.ts): it asks whether the address is taken and then writes. Two parallel
// registrations both read "not taken", and nothing in either create refuses the second.
//
// What the duplicate costs is not a stray row. Every login asks byNormalised, gets two rows, and
// `findByAddress` answers "many" rather than picking - "This address matches more than one
// account. Please contact support." So the person cannot sign in on either account until someone
// fixes the rows by hand.
//
// The index is SPARSE, because the column arrived after the data: a plain unique index permits
// exactly one document without a value, and cannot be built over a collection where every row
// lacks it. Sparse indexes only the documents that carry the field, which is what lets it exist
// before the backfill - and is why it promises nothing about the rows written before it: those are
// the ones the "many" branch above still guards.
//
// It lives here, in the service that writes those rows, rather than in the order service's gather
// of database prerequisites, because `npx prisma db push` DROPS it: the push cannot declare a
// sparse index, and DEPLOY.md measures the next push removing it. A deploy that pushes and
// restarts only this service would otherwise boot a login service with no uniqueness guard on the
// address and say nothing. The shape comes from scripts/lib/index-definition.js, the same
// declaration create-email-normalised-index.mjs builds from.
import { sameIndex, EMAIL_NORMALISED_INDEX } from "../../../../scripts/lib/index-definition.js";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

const COLLECTIONS = ["users", "sellers"];

/**
 * Throws unless both collections carry the sparse unique index on `emailNormalised`. Returns the
 * names it found.
 */
export const assertEmailNormalisedIndex = async (prisma: RawClient): Promise<string[]> => {
  const missing: string[] = [];
  const found: string[] = [];
  for (const collection of COLLECTIONS) {
    let answer: any;
    try {
      answer = await prisma.$runCommandRaw({ listIndexes: collection });
    } catch (error) {
      throw new Error(
        `${collection} cannot be listed (${(error as Error)?.message ?? error}). The one-account-per-address guard is a sparse unique index this deploy creates; run \`node scripts/create-email-normalised-index.mjs\` before starting the service.`,
        { cause: error },
      );
    }
    const indexes = answer?.cursor?.firstBatch ?? [];
    const match = indexes.find((index: any) => sameIndex(index, EMAIL_NORMALISED_INDEX));
    if (match) found.push(`${collection}: ${String(match.name ?? "")}`);
    else {
      const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
      missing.push(`${collection} (found ${names || "none"})`);
    }
  }
  if (missing.length === 0) return found;
  throw new Error(
    [
      `auth-service refuses to start: no sparse unique index on emailNormalised in ${missing.join(" or ")}.`,
      "",
      "Without it two registrations racing for one address can both create an account, because `email` is unique per exact string and the case variants differ. The cost is not a stray row: every lookup asks for the normalised value, finds two, and refuses to pick - so that person cannot sign in on either account until someone fixes the rows by hand.",
      "",
      "Run `node scripts/create-email-normalised-index.mjs`, then `node scripts/create-email-normalised-index.mjs --verify`.",
      "",
      "This index has to be re-created after EVERY `prisma db push`: the push cannot declare a sparse index and removes this one, so the create runs after the push and the verify proves it happened. It is sparse on purpose - it promises nothing about rows written before it existed, and the refusal branch in packages/utils/email.ts is what guards those.",
    ].join("\n"),
  );
};
