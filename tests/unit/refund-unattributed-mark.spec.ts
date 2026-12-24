// The unattributable-refund mark: the fact that an order carries refund money the platform could
// not place, which until this cut lived only on `orders.refundUnattributedAt`.
//
// Two things are pinned here, and they are different things:
//
// - the fold carries the mark, so a projection can answer it at all;
// - the merge between the column and the fold runs in ONE direction. The webhook marks every order
//   on a payment in a single write and appends each order's event after that write commits, because
//   an append that threw inside the transaction would take the hold down with it. So a row whose
//   column says marked and whose log has no event is a state this code produces on purpose, and the
//   reader must hold on it.
import {
  EMPTY_ORDER_STATE,
  ORDER_STATE_FIELD_KEYS,
  deriveOrderState,
  projectOrderState,
  readOrderStateProjection,
  refundUnattributedOf,
  type OrderStateProjection,
} from "../../packages/utils/order-state";

const placed = {
  orderId: "order-1",
  seq: 1,
  kind: "order_placed",
  actorType: "buyer",
  at: new Date("2026-12-01T09:00:00.000Z"),
  data: null,
};
const marked = {
  orderId: "order-1",
  seq: 2,
  kind: "refund_unattributed",
  actorType: "system",
  at: new Date("2026-12-05T10:30:00.000Z"),
  data: null,
};
const attributed = {
  orderId: "order-1",
  seq: 3,
  kind: "refund_attributed",
  actorType: "admin",
  at: new Date("2026-12-06T11:00:00.000Z"),
  data: null,
};

// A snapshot as a build before this field wrote one: every field the projection carries except
// `unattributedAt`. Written out as a literal rather than built by the current writer, because a
// snapshot the current writer made always carries the field and could not show what an old one does.
const STORED_WITHOUT_THE_FIELD = {
  version: 3,
  moneyState: "refund_pending",
  status: "Paid",
  deliveryStatus: "Delivered",
  paymentTerms: null,
  refundedMinor: 0,
  committedMinor: null,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: true,
  wasCancelled: false,
  unknownKinds: [],
};

describe("the unattributable-refund mark in the fold", () => {
  it("records the mark at the event's own instant and clears it again", () => {
    const markedState = deriveOrderState([placed, marked] as any);
    expect(markedState).not.toBeNull();
    expect(markedState!.unattributedAt).toBe("2026-12-05T10:30:00.000Z");

    const clearedState = deriveOrderState([placed, marked, attributed] as any);
    expect(clearedState).not.toBeNull();
    expect(clearedState!.unattributedAt).toBeNull();
  });

  it("answers null on an order the mark never reached", () => {
    expect(deriveOrderState([placed] as any)!.unattributedAt).toBeNull();
    expect(EMPTY_ORDER_STATE.unattributedAt).toBeNull();
  });

  it("is part of the field list the snapshot merge and the replay both walk", () => {
    // The list is written out by hand beside the type, and a field missing from it is a field the
    // merge drops on the way back into a snapshot - which would clear the mark on every heal.
    expect(ORDER_STATE_FIELD_KEYS).toContain("unattributedAt");
    expect([...ORDER_STATE_FIELD_KEYS].sort()).toEqual(Object.keys(EMPTY_ORDER_STATE).sort());
  });
});

describe("a snapshot written before the field existed", () => {
  it("is refused as unreadable rather than read as a row with no mark", () => {
    // Null is a fact: "no mark stands". Answering it for a stored shape that cannot say would print
    // that fact over a row whose column says a mark is there - the defect this cut removes arriving
    // inside its own fix. The refusal sends the reader back to the log, which can answer.
    expect(readOrderStateProjection(STORED_WITHOUT_THE_FIELD)).toBeNull();
  });

  it("is accepted once the field is there, so the refusal above is about this field", () => {
    const readable = readOrderStateProjection({ ...STORED_WITHOUT_THE_FIELD, unattributedAt: null });
    expect(readable).not.toBeNull();
    expect(readable!.unattributedAt).toBeNull();
  });

  it("accepts an instant, and refuses a value that is neither an instant nor null", () => {
    const withInstant = readOrderStateProjection({
      ...STORED_WITHOUT_THE_FIELD,
      unattributedAt: "2026-12-05T10:30:00.000Z",
    });
    expect(withInstant!.unattributedAt).toBe("2026-12-05T10:30:00.000Z");
    expect(readOrderStateProjection({ ...STORED_WITHOUT_THE_FIELD, unattributedAt: 5 })).toBeNull();
  });
});

describe("the merge between the column and the fold", () => {
  // The case the writers produce and neither the fold nor the writer can build for a test: a row
  // whose column carries the mark and whose log has no event for it, because the append runs after
  // the transaction and can fail on its own.
  const columnOnly = {
    refundUnattributedAt: new Date("2026-12-05T10:30:00.000Z"),
    state: deriveOrderState([placed] as any),
  };

  it("holds on a row whose column carries the mark and whose log has no event for it", () => {
    expect(refundUnattributedOf(columnOnly)).toBe(true);
  });

  it("holds on a row whose log carries the mark before the column catches up", () => {
    expect(
      refundUnattributedOf({
        refundUnattributedAt: null,
        state: deriveOrderState([placed, marked] as any),
      }),
    ).toBe(true);
  });

  it("does not hold when neither place carries it", () => {
    expect(
      refundUnattributedOf({
        refundUnattributedAt: null,
        state: deriveOrderState([placed] as any),
      }),
    ).toBe(false);
  });

  it("never lets a fold with no mark take a set column's mark away", () => {
    // The direction that matters. A clear is the only thing that unsets the column, and it writes
    // `refund_attributed` in the same transaction, so a fold answering null over a set column means
    // the append was lost - not that the money was attributed.
    const foldThatCannotSpeak: OrderStateProjection = projectOrderState(null, placed, 1)!;
    expect(refundUnattributedOf({ refundUnattributedAt: columnOnly.refundUnattributedAt, state: foldThatCannotSpeak })).toBe(true);
  });
});
