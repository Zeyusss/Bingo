// A provider refund on a close records the fact without overwriting a case's figure.
//
// The close arms used to write settledRefundRecord/refundRecord under `where: { id, status }`
// alone, so an order a case had priced (refundStatus "manual_pending") or a person was settling
// had its refund fields overwritten by the webhook, and the case's own settle route then matched
// nothing. The provider has already sent the money back - that is what puts the handler there -
// so the close cannot refuse the fact. It declines the row and records the fact on the log.
//
// Row 3469 is the second half of that: the replaced-session claim and its reclaim were given the
// refusal in #2313, and the seller-unavailable close and the completion-refused close kept a
// claim that matched on id and status alone, so the same overwrite was still reachable there.
import fs from "fs";
import path from "path";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { $transaction: jest.fn(), orders: { updateMany: jest.fn(), findUnique: jest.fn() } },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/order-events"),
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
}));

import prisma from "@packages/libs/prisma";
import { recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";
import {
  providerCloseNeedsNoRefundRecord,
  orderCarriesARefundRecord,
  noteProviderRefundOwnedElsewhere,
} from "../../apps/order-service/src/utils/provider-refund-owned-elsewhere";
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";

// A fixture cannot call the mint - `recordRefundObligation` writes rows - so this stands in for it.
// It is the only cast in the file, and the case below it is what keeps the brand from being a
// convention: with the brand dropped from the claim's parameter, that case's directive is unused and
// `typecheck-changed-specs` reds.
const identityOf = (value: string) => value as RefundWriterIdentity;

const db = prisma as any;
const append = recordOrderEventOnly as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction = jest.fn(async (fn: any) => fn({}));
});

describe("the provider-side close yields a refund a case or a person owns", () => {
  // Every status the collection can hold, plus one nobody has written yet. The old guard was a
  // `notIn` over a free String, so it claimed `manual`, `manual_settled`, `pending` and any value
  // invented later - the states it exists to protect. This asserts the row per status rather than
  // the clause's shape, so a status added tomorrow is covered without an edit here.
  const RECORDED = [
    "manual_pending",
    "manual_settled",
    "manual",
    "pending",
    "refunded",
    "disputed",
    "unverified",
    "failed",
    "case_owned_later",
  ];

  it.each(RECORDED)("does not claim a row that records %s", (status) => {
    const row = { id: "order-1", status: "abandoned", refundStatus: status };
    expect(claimMatches(row)).toBe(false);
    // And the close knows why it did not claim it, so the fact is recorded on the log instead.
    expect(orderCarriesARefundRecord(row)).toBe(true);
  });

  // The obligation that runs before the send mints an identity and marks the row pending with it;
  // the close that runs after the send claims the row by that value. This is the shape that decides
  // whether the guard refuses its own writer as well as a case's.
  const claimAccepts = (row: Record<string, any>, writtenBy?: RefundWriterIdentity) => {
    const clause: any = providerCloseNeedsNoRefundRecord(writtenBy);
    const arms: any[] = clause.OR ?? [clause];
    return arms.some((arm) =>
      Object.entries(arm).every(([field, expected]) => {
        if (expected && typeof expected === "object" && "isSet" in (expected as any)) return row[field] === undefined;
        return row[field] === expected;
      }),
    );
  };

  it("closes the row its own obligation marked pending, and refuses the same row marked by another run", () => {
    const mine = "run-that-is-closing";
    const earlier = "run-from-an-earlier-attempt";
    const markedBy = (writer?: string) => ({
      id: "order-1",
      status: "abandoned",
      refundStatus: "pending",
      ...(writer ? { refundWriterId: writer } : {}),
    });

    // Its own pending record: claimed. Without this the session refunds and never closes, which is
    // the defect the four doors were refusing into.
    expect(claimAccepts(markedBy(mine), identityOf(mine))).toBe(true);
    // Another run's pending record: refused. Accepting "pending" on its own would pass the case
    // above and reopen row 3806 - a previous attempt's record is indistinguishable by status.
    expect(claimAccepts(markedBy(earlier), identityOf(mine))).toBe(false);
    // A pending record written before the obligation recorded an identity: refused the same way.
    expect(claimAccepts(markedBy(), identityOf(mine))).toBe(false);
    // And a close that was given no identity claims no pending record at all.
    expect(claimAccepts(markedBy(mine))).toBe(false);
  });

  // The brand, held by the type checker rather than by this file's reading of the signature. If the
  // claim's parameter goes back to `string`, the directive below becomes unused and
  // `typecheck-changed-specs` reds - which is the difference between a rule and a comment, and the
  // whole point of row 3813.
  it("refuses a plain string where an identity is required", () => {
    // @ts-expect-error a string read from a row, an event or another argument is not an identity
    const clause = providerCloseNeedsNoRefundRecord("refundWriterId-read-from-a-row");
    // At runtime the string still builds a clause: the type is what refuses it, so the case is the
    // directive above and this line only shows what the value would have done.
    expect((clause.OR as any[]).length).toBe(3);
  });

  it("claims a row that carries no refund record, in both shapes the collection holds", () => {
    // Checkout writes the column as null; the rows older than that write carry it absent.
    expect(claimMatches({ id: "order-1", status: "abandoned", refundStatus: null })).toBe(true);
    expect(claimMatches({ id: "order-1", status: "abandoned" })).toBe(true);
    expect(orderCarriesARefundRecord({ id: "order-1", status: "abandoned" })).toBe(false);
    expect(orderCarriesARefundRecord({ id: "order-1", refundStatus: "   " })).toBe(false);
  });

  it("builds the claim from the shared absent-column filter", () => {
    // `unset` is the tree's one filter for an optional column: Prisma does not match
    // `{ refundStatus: null }` against a field that was never written, so a bare null test would
    // match no checkout row and the close would silently stop claiming anything.
    expect(providerCloseNeedsNoRefundRecord()).toEqual({
      OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }],
    });
  });

  it("records the provider's amount and refund id on the log instead of the row", async () => {
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-1", total: 250, status: "abandoned", refundStatus: "manual_pending" },
      refunded: true,
      refundId: "re_123",
      eventId: "evt_1",
      arm: "replaced-session-reclaim",
    });

    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
    const event = append.mock.calls[0][1];
    expect(event.kind).toBe("refund_settled");
    expect(event.actorType).toBe("provider");
    expect(event.data.amountMinor).toBe(25000);
    expect(event.data.refundId).toBe("re_123");
    expect(event.data.note).toContain("manual_pending");
    expect(event.data.note).toContain("250.00");
    expect(event.discriminator).toContain("evt_1");
  });

  it("says a refund that has not settled is committed, not settled", async () => {
    await noteProviderRefundOwnedElsewhere({
      order: { id: "order-2", total: 100, status: "abandoned", refundStatus: "disputed" },
      refunded: false,
      refundId: "re_456",
      eventId: "evt_2",
      arm: "replaced-session",
    });
    expect(append.mock.calls[0][1].kind).toBe("refund_committed");
  });

  it("carries the guard on every close arm, in both files that close an order", () => {
    const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), "utf8");
    const orders = read("apps/order-service/src/controllers/order/orders.ts");
    const shared = read("apps/order-service/src/controllers/order/shared.ts");
    // The claim takes the identity the obligation minted for this run, so every arm has to pass
    // one: a call with no argument falls back to refusing every record, including its own.
    const guarded = /AND: \[[^\]]*providerCloseNeedsNoRefundRecord\(\w+\.identity\)[^\]]*\]/g;
    // The replaced-session claim, its reclaim, and the seller-unavailable close.
    expect(orders.match(guarded)?.length).toBe(3);
    // The completion-refused close.
    expect(shared.match(guarded)?.length).toBe(1);
    // The two replaced-session arms note the refund they declined to write, and name themselves.
    expect((orders.match(/noteProviderRefundOwnedElsewhere\(\{/g) ?? []).length).toBe(2);
    // The two session-ending closes do not, and the absence is pinned rather than assumed: each
    // refuses the run earlier, before the provider is asked, so a note written from its claim could
    // never fire. Measured on both specs - the note was called on none of the nine rows that carry
    // a record. A branch added back here is dead code claiming to be the audible half of a refusal.
    expect((shared.match(/noteProviderRefundOwnedElsewhere\(\{/g) ?? []).length).toBe(0);
    expect(orders).not.toContain('arm: "seller-unavailable"');
    expect(shared).not.toContain('arm: "completion-refused"');
  });

});

// The claim's clause read as a predicate over a row: `unset(field)` is the two-arm OR, and a
// matcher that answered yes to everything would make the per-status cases pass on nothing.
function claimMatches(row: Record<string, any>): boolean {
  const clause = providerCloseNeedsNoRefundRecord();
  return (clause.OR as any[]).some((arm) => {
    const spec = arm.refundStatus;
    const present = "refundStatus" in row && row.refundStatus !== undefined;
    if (spec && typeof spec === "object" && "isSet" in spec) return spec.isSet === false ? !present : present;
    return !present || row.refundStatus === spec;
  });
}
