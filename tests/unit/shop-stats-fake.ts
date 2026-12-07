// The database's side of the shop-stat write (row 428). The writer sends either an
// `insert` for a row that does not exist yet or one `update` whose `$inc` carries
// map paths ("countryStats.Egypt"), so a test double has to apply that command to
// its row rather than answer "done": the increment is the write, and a fake that
// never applied it would let a broken path pass. What this fake does not model is
// the filter's cap conditions - those are measured against a real MongoDB in
// tests/integration/shop-analytics-burst.spec.ts, because a fake that answered them
// would only be agreeing with itself.
//
// It does model the two server rules that shaped the writer, because both are
// refusals that read like success from the outside:
//   - code 40, one path named by two operators, answered with ok: 1 and a
//     writeErrors array;
//   - code 224, `$expr` in an upsert's query predicate, refused whether or not the
//     predicate would have matched. The cap conditions are `$expr`, so a writer
//     that put them back on an upsert would fail every first write for a shop, and
//     this fake answers that the way the server does instead of letting it pass.
export const applyShopStats = (rows: any[], command: any) => {
  if (Array.isArray(command.documents)) {
    const document = command.documents[0];
    const shopId = document.shopId && typeof document.shopId === "object" ? document.shopId.$oid : document.shopId;
    if (rows.some((r) => r.shopId === shopId)) {
      return {
        n: 0,
        writeErrors: [
          {
            index: 0,
            code: 11000,
            errmsg: `E11000 duplicate key error collection: shopAnalytics index: shopId_1 dup key: { shopId: ${shopId} }`,
          },
        ],
        ok: 1,
      };
    }
    rows.push({ ...document, shopId, updatedAt: new Date(1) });
    return { n: 1, ok: 1 };
  }

  const { q, u, upsert } = command.updates[0];
  if (upsert && JSON.stringify(q).includes('"$expr"')) {
    return {
      n: 0,
      writeErrors: [
        { index: 0, code: 224, errmsg: "$expr is not allowed in the query predicate for an upsert" },
      ],
      ok: 1,
    };
  }
  // MongoDB refuses an update that names one path from two operators, and it does
  // so with ok: 1 and a writeErrors array - not by throwing. The real server said
  // exactly that about `totalVisitors` sitting in `$inc` and `$setOnInsert` at once
  // (code 40, "Updating the path 'totalVisitors' would create a conflict"), and a
  // fake that merged both silently let the whole suite pass over it.
  const topOf = (path: string) => path.split(".")[0];
  const operators: Record<string, string> = {};
  for (const op of ["$inc", "$set", "$setOnInsert", "$unset"]) {
    for (const path of Object.keys((u as any)[op] ?? {})) {
      const top = topOf(path);
      if (operators[top] && operators[top] !== op) {
        return {
          n: 0,
          writeErrors: [
            {
              index: 0,
              code: 40,
              errmsg: `Updating the path '${top}' would create a conflict at '${top}'`,
            },
          ],
          ok: 1,
        };
      }
      operators[top] = op;
    }
  }
  const shopId = q.shopId && typeof q.shopId === "object" ? q.shopId.$oid : q.shopId;
  let row = rows.find((r) => r.shopId === shopId);
  if (!row) {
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
