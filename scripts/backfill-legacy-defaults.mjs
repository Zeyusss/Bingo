// Gives old rows the defaults that were added to the schema after they were written.
//
// hidden (productReviews, shopReviws), usedCount (discount_codes), isDeleted
// (orders, sellers, users) and sellers.isBlocked are fields with a default. A
// row written before the default existed has the field absent (or null), and
// Prisma does not match an absent required field in a where. The public review filter now carries an isSet arm, so an absent
// `hidden` reads as visible either way; the coupon usage counter still needs the
// value present for its compare-and-set, and so does any read that compares the
// field directly. This sets the default on those rows only.
//
// orders.isDeleted is here for one more reason: on read the connector fills the
// schema default, so code sees false on a row that does not carry the field. The
// admin order list ({ isDeleted: false }) cannot match such a document, and the
// unresolved-intent digest reads it as live and names it bare. Setting false on
// those rows makes the list and the digest agree with what the connector already
// reports. See reportUnresolvedIntents in
// apps/order-service/src/jobs/lifecycle-alerts.ts.
//
//   node scripts/backfill-legacy-defaults.mjs            # dry run
//   node scripts/backfill-legacy-defaults.mjs --apply    # writes
//
// Raw Mongo is used because Prisma cannot filter on an absent required field.
// { field: null } matches both an absent field and a null one. Rows that
// already have a value (true, false, 5, 0) are never touched. Running it twice
// is safe: the second run finds nothing. Dry run by default: it prints one
// count per collection and writes nothing. BACK UP THE DATABASE BEFORE --apply.

import { PrismaClient } from "@prisma/client";

const apply = process.argv.includes("--apply");
const prisma = new PrismaClient();

// shopReviws is the real (misspelled) collection name.
const targets = [
  { collection: "productReviews", field: "hidden", value: false },
  { collection: "shopReviws", field: "hidden", value: false },
  { collection: "discount_codes", field: "usedCount", value: 0 },
  // The filter matches isDeleted absent or null only, never true or false, and
  // `also` adds deletedAt: null so a row that carries deletedAt but lacks
  // isDeleted is left alone: setting false there would put a deleted order back
  // into the admin list. Raw on purpose: Prisma's builder cannot express
  // isDeleted: null against a Boolean (it throws a validation error), so this is
  // the only path that can name these rows.
  { collection: "orders", field: "isDeleted", value: false, also: { deletedAt: null } },
  // Sellers and users carry the same required isDeleted and the same trap: the
  // clause every read shares cannot match an absent field on this client, so a
  // seller or user row written before the column existed is invisible to those
  // reads. Same guard as orders for the same reason - a row that carries
  // deletedAt but lacks isDeleted is left alone, so a deleted row never comes
  // back as live.
  { collection: "sellers", field: "isDeleted", value: false, also: { deletedAt: null } },
  { collection: "users", field: "isDeleted", value: false, also: { deletedAt: null } },
  // sellers.isBlocked is the other arm of the same visibility filter and is
  // required too, so a seller written before it existed is dropped by
  // shop-visibility.ts for that reason alone. No deletedAt guard here: setting
  // isBlocked false on a soft-deleted seller changes nothing a read can see.
  { collection: "sellers", field: "isBlocked", value: false },
  // The rest of the required Booleans that were added to a collection which
  // already had rows. Each one was found by walking the schema's history: the
  // model arrived first, the field later, so rows written in between carry no
  // value and `{ field: false }` cannot match them.
  //   users.isBlocked      2025-07-24 (users: 2025-07-03)
  //   sellers.isVerified   2025-08-11 (sellers: 2025-07-05)
  //   sellers.termsAccepted 2025-08-11 (sellers: 2025-07-05)
  //   abandoned_carts.emailOptOut 2026-12-02 (abandoned_carts: 2025-08-13)
  { collection: "users", field: "isBlocked", value: false },
  { collection: "sellers", field: "isVerified", value: false },
  { collection: "sellers", field: "termsAccepted", value: false },
  { collection: "abandoned_carts", field: "emailOptOut", value: false },
];

if (apply) console.log("--apply: writing. Make sure the database is backed up.");

for (const { collection, field, value, also } of targets) {
  const filter = { [field]: null, ...(also ?? {}) };
  const found = await prisma.$runCommandRaw({ count: collection, query: filter });
  console.log(`${collection}: ${found.n} rows have ${field} absent or null.`);
  if (apply && found.n > 0) {
    const res = await prisma.$runCommandRaw({
      update: collection,
      updates: [{ q: filter, u: { $set: { [field]: value } }, multi: true }],
    });
    console.log(`${collection}: set ${field} to ${JSON.stringify(value)} on ${res.nModified} rows.`);
  }
}
if (!apply) console.log("Dry run. Pass --apply to write.");
await prisma.$disconnect();
