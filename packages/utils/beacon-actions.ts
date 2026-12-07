// The storefront beacon's action vocabulary, in one file because two services have to
// agree about it: product-service accepts the event (apps/product-service/src/
// controllers/track.ts) and kafka-service decides what to record for it
// (apps/kafka-service/src/main.ts). They had drifted apart (row 878). The storefront
// posts update_cart_quantity on every quantity change
// (apps/user-ui/src/store/index.tsx:542), the beacon accepted it, and the consumer's
// validActions had no branch for it, so the event was accepted at the door, produced
// to the topic, committed past and never written - dropped by a bare `return` with no
// line, no counter and no dead letter. Nothing in either file could tell a deliberate
// no-op from a gap.
//
// So the vocabulary is one list, split in two: what this consumer records, and what
// it accepts and deliberately records nothing for. The second half is a decision, not
// a dumping ground: each entry says why it moves nothing, and a spec fails when the
// beacon accepts an action that is in neither half.
export const RECORDED_ACTIONS = [
  "add_to_cart",
  "remove_from_cart",
  "add_to_wishlist",
  "remove_from_wishlist",
  "product_view",
  // Counted by the consumer's own branch: it is shop traffic, not a buyer action.
  "shop_visit",
] as const;

export const IGNORED_ACTIONS = [
  // Posted on every quantity change. The counters this consumer keeps are views,
  // cart adds, wishlist adds and purchases; a quantity change moves none of them,
  // and the product's own cart count is already counted by add_to_cart. Recording it
  // would need a counter nothing reads, so it is accepted and recorded nowhere on
  // purpose - not because the branch was missing.
  "update_cart_quantity",
  // The storefront's login-prompt kinds (apps/user-ui/src/store/index.tsx:38). They
  // are UI state, not events: the storefront never posts them. They stay accepted so
  // an older client that did post one is not refused at the door.
  "cart",
  "wishlist",
  "chat",
  // A blog like (apps/user-ui/src/hooks/useBlogs.ts). No counter in this consumer
  // reads it, and the blog has no analytics of its own.
  "liked",
] as const;

export const BEACON_ACTIONS = [...RECORDED_ACTIONS, ...IGNORED_ACTIONS] as const;

const recorded = new Set<string>(RECORDED_ACTIONS);
const ignored = new Set<string>(IGNORED_ACTIONS);

export const isRecordedAction = (action: string) => recorded.has(action);
export const isIgnoredAction = (action: string) => ignored.has(action);
