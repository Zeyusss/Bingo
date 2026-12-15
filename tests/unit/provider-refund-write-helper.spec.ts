// The wrapper both refund specs call, pinned rather than assumed.
//
// `providerRefundWrite` answers with a union: a write that landed, or a refusal when the row already
// carries one of the refunds this write would count as failed. The wrapper in tests/helpers turns a
// refusal into a throw so the eleven call sites can read `where`, `data` and `recordsMoney` directly.
//
// That wrapper is correct today because the writer is synchronous and its refusal arm carries no
// `recordsMoney`: the type-level `Extract` picks the landed arms, and `"refused" in write` narrows the
// same way at runtime. Neither property is pinned by the writer, and both failures are silent - make the
// writer return a promise, or give the refusal arm a `recordsMoney` field, and `"refused" in write` is a
// check that never fires, every call site reads fields off a union as undefined, and every case still
// passes because nothing calls the wrapper with a row that refuses.
//
// So this case does exactly that: it calls the wrapper with the tombstoned row and expects the throw.
// Making the writer `async` reds it too, because `"refused" in write` is false on a promise - the same
// line, the same silence.
// The integration spec that proves the absent-field premise declares the writer as `any`, so the spec
// type-check cannot see into it at all - this is the only typed protection on that arm.
// The writer module builds its prisma client at import time; these cases never open a connection.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { orders: {} } }));

import { providerRefundWrite } from "../helpers/provider-refund-write";

// A row that already reported this refund as failed. The writer refuses rather than counting money the
// provider failed to move.
const tombstoned = {
  recordedMinor: 0,
  refundedMinor: 5000,
  refundIds: ["re_tombstoned"],
  refundFailedIds: ["re_tombstoned"],
};

it("throws on that refusal, which is what the call sites depend on", () => {
  expect(() => providerRefundWrite(tombstoned)).toThrow(/refusal \(id_already_failed\)/);
});

it("still returns a landed write unchanged, so it is not throwing at everything", () => {
  const write = providerRefundWrite({ recordedMinor: 0, refundedMinor: 5000, refundIds: ["re_1"], refundFailedIds: [] });
  expect(write.recordsMoney).toBe(true);
  expect(write.data.refundStatus).toBe("refunded");
});
