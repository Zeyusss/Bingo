// The figure a person records for what a capless refund row still owes.
//
// Its own module rather than a helper on utils/refund-queue.ts, and the reason is a transpile
// artefact rather than taste: a name added to that module's existing import block was emitted with
// its reference left bare - the sibling imports became `(0, refund_queue_1.name)(...)` and this one
// stayed `refundOwedMinorFromEgp(...)` - so the page threw "refundOwedMinorFromEgp is not defined"
// at run time under the test transform while the module demonstrably exported it. From a module
// with one import the same function binds. One file, one import, no artefact.
import { toMinorUnits } from "@packages/utils/currency";

export const refundOwedMinorFromEgp = (amountText: string): number | null => {
  const text = String(amountText ?? "")
    .trim()
    .replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  return toMinorUnits(text);
};
