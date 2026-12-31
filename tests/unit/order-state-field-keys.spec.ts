// The list a heal carries over is hand-written, and nothing checked it against the type or the
// constant until this case existed.
//
// `logSilentFields` walks `ORDER_STATE_FIELD_KEYS` and takes the snapshot's answer for every field
// the fold did not decide. A field the type gains and the list does not is therefore not a compile
// error and not a red case: it is a field a heal silently resets to the identity value, on the one
// path whose whole job is not to lose what the snapshot knows. Measured before this case: adding a
// field to the type and to `EMPTY_ORDER_STATE` and leaving the list alone kept 92 tests across 9
// suites green while a snapshot carrying the field merged to its identity.
//
// Both directions are checked, because the constant and the type can drift from each other as well
// as from the list: the compile-time half catches a field the type has and the list lacks, and the
// runtime half catches a key one of them carries that the other does not.
//
// The neighbouring list in the same file is guarded exactly this way already - `KNOWN_ORDER_EVENT_KINDS`
// says in its own comment that it is checked against the switch's labels by
// tests/unit/order-state-fold-reduce.spec.ts. This one carried the same kind of comment and no
// equivalent case.
import {
  EMPTY_ORDER_STATE,
  ORDER_STATE_FIELD_KEYS,
  logSilentFields,
} from "../../packages/utils/order-state";
import type { OrderStateFields } from "../../packages/utils/order-state";

type ListedKey = (typeof ORDER_STATE_FIELD_KEYS)[number];
type Unlisted = Exclude<keyof OrderStateFields, ListedKey>;

// The type-level half. If a field is added to `OrderStateFields` and not to the list, `Unlisted`
// stops being `never` and this line is a type error rather than a failing expectation - which is
// the earliest place the defect can be caught.
const everyFieldIsListed: Unlisted extends never ? true : ["a field is missing from ORDER_STATE_FIELD_KEYS", Unlisted] = true;

const snapshot: OrderStateFields = {
  ...EMPTY_ORDER_STATE,
  status: "Paid",
  moneyState: "paid",
  refundedMinor: 12_500,
  problemOpen: true,
};

describe("the fields a heal carries over", () => {
  it("lists every field the type has", () => {
    expect(everyFieldIsListed).toBe(true);
  });

  it("lists exactly the keys the empty state carries, in neither direction more", () => {
    expect([...ORDER_STATE_FIELD_KEYS].sort()).toEqual(Object.keys(EMPTY_ORDER_STATE).sort());
  });

  it("carries the snapshot's answer for every field the log did not decide, but never its provenance", () => {
    // Nothing determined: every listed field comes from the snapshot, so a field missing from the
    // list is a field this returns undefined for and the caller then resets - with one exception,
    // and it is the exception this case exists to pin.
    const carried = logSilentFields(snapshot, {});

    for (const key of ORDER_STATE_FIELD_KEYS) {
      if (key === "refundedMinorSource") continue;
      expect(carried[key]).toEqual(snapshot[key]);
    }

    // The figure is carried and where it came from is not. A snapshot's provenance describes the
    // write that produced it; handing it to the row being written would claim the log spoke about a
    // figure it never named, which is the one thing the field exists to stop. The caller recomputes
    // it from the fold it just did plus the column, so `undefined` here is the contract rather than
    // an omission - and a change that starts inheriting it again reds this line.
    expect(carried.refundedMinor).toBe(snapshot.refundedMinor);
    expect(carried.refundedMinorSource).toBeUndefined();
  });

  it("carries the order's total, so a heal cannot reset it to nobody-can-price-this-row", () => {
    // Row 3371. `totalMinor` is on the list rather than left to the compiler, and this is the case
    // that says why: the refund arm reads it, so a heal that dropped it would turn an order with a
    // total into one nobody can price, and the arm would fall back to the reading this row exists to
    // remove - a settlement of nothing classified as a part refund, on a row that had the figure all
    // along. The list is what `logSilentFields` walks, so the choice is the list's, not the type's.
    const withTotal = logSilentFields({ ...snapshot, totalMinor: 50_000 }, {});
    expect(withTotal.totalMinor).toBe(50_000);
    // Null is a fact and it survives as one: the snapshot said nobody can price this row, and a heal
    // has no better answer than the snapshot's.
    expect(logSilentFields({ ...snapshot, totalMinor: null }, {}).totalMinor).toBeNull();
    // And the log's own answer wins where the fold decided it, like every other field.
    expect(
      logSilentFields({ ...snapshot, totalMinor: 50_000 }, { totalMinor: true }).totalMinor,
    ).toBeUndefined();
  });

  it("takes the fold's answer for a field the log did decide, and the snapshot's for the rest", () => {
    const carried = logSilentFields(snapshot, { status: true });

    expect(carried.status).toBeUndefined();
    expect(carried.moneyState).toBe(snapshot.moneyState);
    expect(carried.refundedMinor).toBe(12_500);
  });
});
