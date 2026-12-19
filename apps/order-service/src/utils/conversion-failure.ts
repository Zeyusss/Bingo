// The predicate and the field reader moved to `@packages/utils/conversion-failure` when a
// reader in another service needed the same answer. This path stays, re-exporting, so every
// caller in this service keeps its one import and no second copy of the rule can appear here.
export { isConversionFailure, conversionFieldOf, conversionValueOf } from "@packages/utils/conversion-failure";
