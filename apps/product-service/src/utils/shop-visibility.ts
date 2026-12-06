// Which shops the public may see, and the products filter built from it.
//
// The implementation moved to packages/libs/mongo/shop-visibility.ts when the
// recommendation service needed the same rule (row 372): it serves the same
// catalogue to the same buyers, and a second copy of this predicate is how the
// two surfaces end up disagreeing about what "visible" means. This module stays
// as the product service's name for it, so its call sites and their spec are
// unchanged.

export {
  visibleShopIds,
  visibleProductShopFilter,
} from "@packages/libs/mongo/shop-visibility";
