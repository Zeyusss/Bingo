// The revenue fold requires the columns it reads.
//
// `netRevenueOf` takes five fields and reads every one of them. While they were optional, a caller
// whose select missed a column and a caller whose row genuinely held nothing handed it the same value,
// and the fold priced both the same - `refundSettledMinor` in particular fell through to the order
// total, reporting a partly refunded order at full value. Nothing threw, and no case could see it,
// because the defect was a missing type rather than a wrong expression.
//
// The guard is the type, so the cases are `@ts-expect-error`: the repo typecheck fails if a field goes
// optional again, because the directive would then be unused. The runtime assertions are here so each
// case is also a case - the answer the fold gives when a caller does not state a field is pinned, and
// it is the answer that made the type worth tightening.
import { netRevenueOf } from "../../packages/utils/order-status";

const complete = {
  total: 100,
  refundedMinor: null as number | null,
  refundStatus: null as string | null,
  refundUnattributedAt: null as Date | string | null,
  refundSettledMinor: null as number | null,
};

it("prices a row that states every field", () => {
  expect(netRevenueOf(complete)).toBe(100);
});

it("refuses, at the type, a row that did not state the total", () => {
  // @ts-expect-error the fold reads total, so a caller that does not state it is a compile error
  expect(netRevenueOf({ ...complete, total: undefined })).toBe(0);
});

it("refuses, at the type, a row that did not state the committed figure", () => {
  // @ts-expect-error the fold reads refundedMinor, and an absent one is not a settled refund
  expect(netRevenueOf({ ...complete, refundedMinor: undefined })).toBe(100);
});

it("refuses, at the type, a row that did not state the settled figure", () => {
  // The dangerous direction: a missing settled figure used to read as "nothing came back", which
  // reports a partly refunded order at full value.
  // @ts-expect-error the fold reads refundSettledMinor
  expect(netRevenueOf({ ...complete, refundSettledMinor: undefined })).toBe(100);
});

it("refuses, at the type, a row that did not state the unattributed marker", () => {
  // @ts-expect-error the fold reads refundUnattributedAt to decide whether it can attribute the money
  expect(netRevenueOf({ ...complete, refundUnattributedAt: undefined })).toBe(100);
});

it("refuses, at the type, a row that did not state the refund status", () => {
  // @ts-expect-error the fold reads refundStatus, and an absent one skips the refunded arm
  expect(netRevenueOf({ ...complete, refundStatus: undefined })).toBe(100);
});
