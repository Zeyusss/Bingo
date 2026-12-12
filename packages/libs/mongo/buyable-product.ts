import { withProductNotDeleted } from "@packages/libs/mongo/unset";

// Shared by cart reminders and abandoned-checkout recovery emails.
export const buyableProductWhere = withProductNotDeleted({
  status: "Active",
  stock: { gt: 0 },
});
