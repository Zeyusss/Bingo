// The buyer's action history, as a pure function.
//
// The merge is the whole rule about what the array looks like after one event, and
// it is worth pinning apart from the write: the compare-and-swap decides whether a
// merge lands, this decides what a landing merge produces.
//
// The case that is here for a reason: the 100-entry cap. Base applied it after the
// removal branches; the rewrite returned from those branches before reaching it, so
// the bound held on the paths that could not exceed it and was skipped on the ones
// that can. The order service appends a purchase per order line and has no cap of
// its own, so a buyer with a long history who then removes something from their cart
// was the case that grew the array past the bound and kept it there.
import {
  MAX_STORED_ACTIONS,
  mergeAnalyticsAction,
} from "../../packages/utils/user-analytics-actions";

const at = new Date("2026-12-07T09:00:00.000Z");

const entry = (productId: string, action: string) => ({
  productId,
  shopId: "shop-1",
  action,
  timestamp: at,
});

const history = (count: number) =>
  Array.from({ length: count }, (_, index) => entry(`p${index}`, "product_view"));

it("caps the array on the removal path, which is the one that can grow it", () => {
  const stored = history(MAX_STORED_ACTIONS + 5);
  stored[2] = entry("target", "add_to_cart");

  const merged = mergeAnalyticsAction(
    stored,
    { productId: "target", action: "remove_from_cart" },
    at,
  );

  expect(merged).toHaveLength(MAX_STORED_ACTIONS);
  expect(merged.some((item) => item.productId === "target" && item.action === "add_to_cart")).toBe(false);
  // The newest are the ones kept: the cap drops from the front.
  expect(merged[merged.length - 1].productId).toBe(`p${MAX_STORED_ACTIONS + 4}`);
});

it("caps the array when a purchase is appended to a full history", () => {
  const stored = history(MAX_STORED_ACTIONS);

  const merged = mergeAnalyticsAction(
    stored,
    { productId: "bought", action: "purchase", source: "order" },
    at,
  );

  expect(merged).toHaveLength(MAX_STORED_ACTIONS);
  expect(merged[0].productId).toBe("p1");
  expect(merged[merged.length - 1]).toMatchObject({ productId: "bought", action: "purchase" });
});

it("leaves the array it was handed alone", () => {
  const stored = history(3);
  const before = JSON.stringify(stored);

  mergeAnalyticsAction(stored, { productId: "p9", action: "product_view" }, at);

  // The caller keeps using that array as the value it compares against, so a merge
  // that mutated it would make every attempt match its own write.
  expect(JSON.stringify(stored)).toBe(before);
});

it("ignores a purchase that did not come from the order service", () => {
  // Row 138: the beacon knows a session, not a sale, so an event claiming a
  // purchase must not reach the array at all - a forged or duplicated one would
  // move the history the recommendations are built from.
  const fromEvent = mergeAnalyticsAction([], { productId: "p1", action: "purchase" }, at);
  expect(fromEvent).toEqual([]);

  const fromOrder = mergeAnalyticsAction(
    [],
    { productId: "p1", action: "purchase", source: "order" },
    at,
  );
  expect(fromOrder).toHaveLength(1);
});

it("appends a view once when the broker delivers the same record again", () => {
  // Row 643: a batch whose offset commit failed is delivered again, and every view
  // in it used to append again - on every further failed commit. The origin is the
  // record's identity, so a replay finds the entry it already made. A second look
  // at the same product is a different record, carries a different offset, and
  // still counts: the two cases below separate them.
  const origin = "users-events:0:42";
  const first = mergeAnalyticsAction(
    [],
    { productId: "p1", action: "product_view", origin },
    at,
  );
  expect(first).toHaveLength(1);
  expect(first[0].origin).toBe(origin);

  const replay = mergeAnalyticsAction(
    first,
    { productId: "p1", action: "product_view", origin },
    new Date(at.getTime() + 4_000),
  );
  expect(replay).toHaveLength(1);

  const secondLook = mergeAnalyticsAction(
    replay,
    { productId: "p1", action: "product_view", origin: "users-events:0:43" },
    at,
  );
  expect(secondLook).toHaveLength(2);
});

it("does not dedupe views that carry no record, and does not lose a cap slot to a replay", () => {
  // The order service appends purchases from a committed order, so nothing it
  // writes carries an origin; a view without one is still a view.
  const first = mergeAnalyticsAction([], { productId: "p1", action: "product_view" }, at);
  const second = mergeAnalyticsAction(first, { productId: "p1", action: "product_view" }, at);
  expect(second).toHaveLength(2);

  // A replay on a full history must not push a real action out of the cap.
  const stored = history(MAX_STORED_ACTIONS);
  const replayed = mergeAnalyticsAction(
    stored,
    { productId: "p1", action: "product_view", origin: "users-events:0:9" },
    at,
  );
  expect(replayed).toHaveLength(MAX_STORED_ACTIONS);
  expect(replayed[0].productId).toBe("p1");
  const again = mergeAnalyticsAction(
    replayed,
    { productId: "p1", action: "product_view", origin: "users-events:0:9" },
    at,
  );
  // The entry is already there, so the second delivery changes nothing at all.
  expect(again).toEqual(replayed);
});

it("counts two views of one product as two entries", () => {
  const merged = mergeAnalyticsAction(
    [entry("p1", "product_view")],
    { productId: "p1", action: "product_view" },
    at,
  );
  expect(merged).toHaveLength(2);
});

it("does not stack a second add of the same product", () => {
  const merged = mergeAnalyticsAction(
    [entry("p1", "add_to_cart")],
    { productId: "p1", action: "add_to_cart" },
    at,
  );
  expect(merged).toHaveLength(1);
});

it("removes only the cart entry the event names", () => {
  const merged = mergeAnalyticsAction(
    [entry("p1", "add_to_cart"), entry("p2", "add_to_cart"), entry("p1", "product_view")],
    { productId: "p1", action: "remove_from_cart" },
    at,
  );
  expect(merged.map((item) => `${item.action}:${item.productId}`)).toEqual([
    "add_to_cart:p2",
    "product_view:p1",
  ]);
});

// The order service used to stamp a purchase with `timeStamp: Date.now()`. Nothing
// reads either key, so a row written before the merge carries one shape and every row
// written after carries the other, and any consumer outside this repo would see both.
// The next write normalises what it carries, which is why this is a property of the
// merge and not of a migration.
it("rewrites a legacy timeStamp entry as timestamp on the next write", () => {
  const legacy = {
    productId: "p1",
    shopId: "s1",
    action: "product_view",
    timeStamp: 1700000000000,
  };

  const next = mergeAnalyticsAction(
    [legacy],
    { action: "add_to_cart", productId: "p2", shopId: "s1" },
    at,
  );

  expect(next).toHaveLength(2);
  expect("timeStamp" in next[0]).toBe(false);
  expect(next[0].timestamp).toEqual(new Date(1700000000000));
  expect(next[1].timestamp).toEqual(at);
});
