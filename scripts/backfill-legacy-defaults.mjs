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
  // discount_codes is handled after this loop: its value is not a constant.
  // Writing 0 to a code that has already been redeemed hands its whole quota
  // back, and the discount is given away on real orders - the filter cannot
  // see that, because absent is exactly the case it matches.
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
];

/** Up to five ids the filter matches, so a printed count can be checked against documents. */
const sampleIds = async (collection, filter) => {
  const res = await prisma.$runCommandRaw({
    find: collection,
    filter,
    limit: 5,
    projection: { _id: 1 },
  });
  return (res.cursor?.firstBatch ?? []).map((row) => String(row._id));
};

if (apply) console.log("--apply: writing. Make sure the database is backed up.");

for (const { collection, field, value, also } of targets) {
  const filter = { [field]: null, ...(also ?? {}) };
  const found = await prisma.$runCommandRaw({ count: collection, query: filter });
  console.log(`\n${collection}.${field}`);
  console.log(`  filter: ${JSON.stringify(filter)}`);
  console.log(`  ${found.n} rows have ${field} absent or null.`);
  if (found.n > 0) {
    console.log(`  sample ids: ${(await sampleIds(collection, filter)).join(", ")}`);
  }
  if (apply && found.n > 0) {
    const res = await prisma.$runCommandRaw({
      update: collection,
      updates: [{ q: filter, u: { $set: { [field]: value } }, multi: true }],
    });
    console.log(`${collection}: set ${field} to ${JSON.stringify(value)} on ${res.nModified} rows.`);
  }
}
// discount_codes.usedCount, one row at a time. The value written is the number
// of orders that name the code, not 0: a code that has already been redeemed
// keeps the usage it really had. A row whose usage is above its own maxUses is
// held out of the apply and listed, because the two records disagree and a
// person has to say which one is right.
console.log("\ndiscount_codes.usedCount");
const usedFilter = { usedCount: null };
const usedFound = await prisma.$runCommandRaw({ count: "discount_codes", query: usedFilter });
console.log(`  filter: ${JSON.stringify(usedFilter)}`);
console.log(`  ${usedFound.n} rows have usedCount absent or null.`);

if (usedFound.n > 0) {
  const rows = await prisma.$runCommandRaw({
    find: "discount_codes",
    filter: usedFilter,
    projection: { _id: 1, discountCode: 1, maxUses: 1 },
  });
  const held = [];
  for (const row of rows.cursor?.firstBatch ?? []) {
    const code = row.discountCode;
    const orders = await prisma.$runCommandRaw({ count: "orders", query: { couponCode: code } });
    const used = orders.n;
    const maxUses = row.maxUses ?? null;
    const overLimit = maxUses !== null && used > maxUses;
    console.log(
      `  ${code}: maxUses ${maxUses === null ? "unlimited" : maxUses}, orders referencing it ${used}` +
        (overLimit
          ? `  HELD: usage above the limit. Honest value is ${used} - the orders that name it - not 0 and not ${maxUses}`
          : ""),
    );
    if (overLimit) {
      held.push({ id: String(row._id), code, used, maxUses });
      continue;
    }
    if (apply) {
      const res = await prisma.$runCommandRaw({
        update: "discount_codes",
        updates: [{ q: { _id: row._id, usedCount: null }, u: { $set: { usedCount: used } } }],
      });
      console.log(`    set usedCount to ${used} (${res.nModified} rows).`);
    }
  }
  if (held.length > 0) {
    console.log(`  ${held.length} rows held out of the apply:`);
    for (const row of held) console.log(`    ${row.code} (${row.id}): used ${row.used}, maxUses ${row.maxUses}`);
  }
}

// address.isDefault, one default per account. A row written before the column
// existed carries no value; the connector fills the schema default on read, so it
// reads as the default while no `where: { isDefault: true }` can match it. The
// honest value is not a constant: writing false to every such row would leave an
// account with several addresses and no default, and the cart would fall back to
// whichever comes first - a wrong delivery address nobody chose.
//
// So this one decides: per account, the most recently created address becomes the
// default and every other address of that account is written false. The rule is
// printed with the ids so it can be read and disagreed with.
console.log("\naddress.isDefault");
const addrFilter = { isDefault: null };
const addrFound = await prisma.$runCommandRaw({ count: "address", query: addrFilter });
console.log(`  filter: ${JSON.stringify(addrFilter)}`);
console.log(`  ${addrFound.n} address rows have isDefault absent or null.`);

if (addrFound.n > 0) {
  const grouped = await prisma.$runCommandRaw({
    aggregate: "address",
    pipeline: [
      { $match: addrFilter },
      { $sort: { createdAt: -1 } },
      { $group: { _id: "$userId", ids: { $push: "$_id" }, newest: { $first: "$_id" } } },
    ],
    cursor: {},
  });
  for (const group of grouped.cursor?.firstBatch ?? []) {
    const ids = (group.ids ?? []).map((id) => String(id));
    const chosen = String(group.newest);
    console.log(
      `  user ${group._id}: ${ids.length} addresses without a value, default -> ${chosen} (most recently created)`,
    );
    console.log(`    ids: ${ids.join(", ")}`);
    if (apply) {
      await prisma.$runCommandRaw({
        update: "address",
        updates: [{ q: { _id: group.newest }, u: { $set: { isDefault: true } } }],
      });
      const others = (group.ids ?? []).filter((id) => String(id) !== chosen);
      if (others.length > 0) {
        await prisma.$runCommandRaw({
          update: "address",
          updates: [{ q: { _id: { $in: others } }, u: { $set: { isDefault: false } }, multi: true }],
        });
      }
      console.log(`    wrote true to ${chosen}, false to ${others.length} others`);
    }
  }
}

if (!apply) console.log("Dry run. Pass --apply to write.");
await prisma.$disconnect();
