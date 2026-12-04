// Plans the merge of image rows that share one file_id, so a unique index on
// images.file_id can be added. Pure: no database, no writes.
//
// A row is { id, file_id, shopId, userId, productsId, productShopId, shopAvatarOf, userAvatarOf }
// where shopAvatarOf / userAvatarOf are the ids of shops / users whose avatarId
// is this row (arrays, usually empty).
//
// A group (same file_id, 2+ rows) is merged only when it is clearly one file of
// one owner:
//   - at most one distinct owner (the product's shop, else the row's shop, else the user),
//   - at most one distinct product.
// Then one row is kept (the one on the product, else one an avatar uses, else the
// oldest id), avatars that pointed at a removed row are pointed at the kept row,
// and a kept row with no shop/user takes it from a removed one. Anything else is
// reported as a conflict and left alone: it needs a person to say who owns the file.

// Every claim on the file, not just the row's own columns: a row that is u2's
// avatar is u2's file even with no userId on it, so merging it into u1's row
// would silently repoint u2's avatar at u1's picture.
const ownersOf = (row) => {
  const owners = [];
  if (row.productShopId) owners.push(`shop:${row.productShopId}`);
  if (row.shopId) owners.push(`shop:${row.shopId}`);
  if (row.userId) owners.push(`user:${row.userId}`);
  for (const id of row.shopAvatarOf ?? []) owners.push(`shop:${id}`);
  for (const id of row.userAvatarOf ?? []) owners.push(`user:${id}`);
  return owners;
};

const hasAvatar = (row) => (row.shopAvatarOf?.length ?? 0) + (row.userAvatarOf?.length ?? 0) > 0;

const planImageDedupe = (rows) => {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.file_id)) groups.set(row.file_id, []);
    groups.get(row.file_id).push(row);
  }
  const merges = [];
  const conflicts = [];
  let unique = 0;
  for (const [fileId, group] of groups) {
    if (group.length === 1) { unique++; continue; }
    const owners = new Set(group.flatMap(ownersOf));
    const products = new Set(group.map((row) => row.productsId).filter(Boolean));
    if (owners.size > 1) {
      conflicts.push({ fileId, reason: "different owners", rowIds: group.map((r) => r.id) });
      continue;
    }
    if (products.size > 1) {
      conflicts.push({ fileId, reason: "on different products", rowIds: group.map((r) => r.id) });
      continue;
    }
    const sorted = [...group].sort((a, b) => (a.id < b.id ? -1 : 1));
    const keeper = sorted.find((r) => r.productsId) ?? sorted.find(hasAvatar) ?? sorted[0];
    const removed = sorted.filter((r) => r.id !== keeper.id);
    const repoint = [];
    for (const row of removed) {
      for (const id of row.shopAvatarOf ?? []) repoint.push({ model: "shops", id, toRowId: keeper.id });
      for (const id of row.userAvatarOf ?? []) repoint.push({ model: "users", id, toRowId: keeper.id });
    }
    // an avatar pointing at the keeper AND another avatar-row of a different owner is
    // already excluded above (different owners); two avatar rows of one owner collapse here.
    const fill = {};
    if (!keeper.shopId) { const r = removed.find((x) => x.shopId); if (r) fill.shopId = r.shopId; }
    if (!keeper.userId) { const r = removed.find((x) => x.userId); if (r) fill.userId = r.userId; }
    merges.push({ fileId, keepRowId: keeper.id, deleteRowIds: removed.map((r) => r.id), repoint, fill });
  }
  return { merges, conflicts, uniqueFiles: unique, totalRows: rows.length };
};

module.exports = { planImageDedupe };
