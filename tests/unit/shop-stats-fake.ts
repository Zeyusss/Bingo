// The database's side of the shop-stat write (row 428). The writer sends one
// `update` command whose `$inc` carries map paths ("countryStats.Egypt"), so a
// test double has to apply that command to its row rather than answer "done": the
// increment is the write, and a fake that never applied it would let a broken path
// pass. What this fake does not model is the filter's cap conditions - those are
// measured against a real MongoDB in tests/integration/shop-analytics-burst.spec.ts,
// because a fake that answered them would only be agreeing with itself.
export const applyShopStats = (rows: any[], command: any) => {
  const { q, u, upsert } = command.updates[0];
  const shopId = q.shopId && typeof q.shopId === "object" ? q.shopId.$oid : q.shopId;
  let row = rows.find((r) => r.shopId === shopId);
  if (!row) {
    // The writer upserts, so a missing row is created by this same command. A fake
    // that answered n: 0 here would be modelling a database the code no longer
    // talks to, and every "first event for a shop" case would pass for the wrong
    // reason.
    if (!upsert) return { n: 0, nModified: 0 };
    row = { shopId, updatedAt: new Date(1), ...(u.$setOnInsert ?? {}) };
    rows.push(row);
  }

  for (const [path, by] of Object.entries<any>(u.$inc ?? {})) {
    const parts = path.split(".");
    let node: any = row;
    for (const part of parts.slice(0, -1)) {
      if (!node[part] || typeof node[part] !== "object") node[part] = {};
      node = node[part];
    }
    const leaf = parts[parts.length - 1];
    node[leaf] = (Number(node[leaf]) || 0) + by;
  }
  for (const [key, value] of Object.entries<any>(u.$set ?? {})) row[key] = value;
  row.updatedAt = new Date(+row.updatedAt + 1);
  return { n: 1, nModified: 1 };
};
