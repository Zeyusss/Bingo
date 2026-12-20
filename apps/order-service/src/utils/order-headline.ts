// The order's headline reader now lives in `@packages/utils/order-headline-for-order`, because
// the seller service needs the same reader and a second copy of it is the defect this module
// exists to prevent: two places deciding what an order's status is, disagreeing on the row
// where they matter. This file stays so the imports written against it keep resolving.
export * from "@packages/utils/order-headline-for-order";
