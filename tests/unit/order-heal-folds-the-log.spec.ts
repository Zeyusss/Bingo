// A heal folds the LOG, not the snapshot that is behind it.
//
// A heal is the write that happens when an order's log runs past its `stateVersion`. Its row is
// therefore, by definition, one whose snapshot is behind its log - and the writer used to fold
// from that snapshot whenever it was readable, then stamp the result at the log's head number.
// The stamp is what every reader trusts: `orderStateForScreen` returns the snapshot when its
// version is the row's, so the heal made a stale state current and the page showed Pending and
// unpaid for an order whose log said it was paid and delivered. The replay's `projection-stale`
// arm could not fire on that row any more either, because the stamp no longer disagreed.
//
// The other half is the reason the fix is not "fold the log and forget the snapshot": an old log
// never named a problem, a case or a refund that a later column recorded, so those fields have to
// come from the snapshot. That distinction - what the log decided, versus what it never spoke
// about - is the one the replay draws as `log-silent`, and it is what the second case here holds.
import {
  deriveOrderState,
  deriveOrderStateFromProjection,
  orderStateForScreen,
  type OrderStateProjection,
} from "../../packages/utils/order-state";
import { recordOrderEvent, recordOrderEventOnly } from "../../apps/order-service/src/utils/order-events";
import { rawCommandDouble } from "../helpers/raw-command";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const at = new Date("2026-12-05T09:00:00.000Z");

// The log as the order actually lived it: placed, paid, delivered. The row's snapshot was taken
// at version 1 - before the payment and the delivery were recorded - which is exactly the state a
// heal exists to catch up.
const log = [
  { orderId: "o1", seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01"), data: null },
  { orderId: "o1", seq: 2, kind: "payment_settled", actorType: "system", at: new Date("2026-12-02"), data: null },
  { orderId: "o1", seq: 3, kind: "delivered", actorType: "seller", at: new Date("2026-12-04"), data: null },
];

const staleSnapshot: OrderStateProjection = {
  version: 1,
  status: "pending_payment",
  deliveryStatus: "Ordered",
  moneyState: "unpaid",
  paymentTerms: null,
  // Row 3371: the total the placement event states. Null here because this literal's log carries
  // no placement event with a figure, and null is the answer for a row nobody priced - the same
  // fact the refund arm reads, not a zero standing in for one.
  totalMinor: null,
  refundedMinor: 0,
  // A projection literal has to name every field the reader requires, provenance included. This
  // one names the fold's answer, because the order it describes was placed and nothing else: the
  // log decided the zero. What the parser does with a snapshot written before the field existed is
  // a separate case in order-projection.spec.ts, and the heal path below never reads this field -
  // it folds the log, then seeds the column.
  refundedMinorSource: "events",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
  wasCancelled: false,
  committedMinor: null,
  // The mark's instant is a field the fold writes, so a projection literal has to carry it: the
  // reader refuses one that does not name every field, and a literal without it does not compile.
  unattributedAt: null,
  unknownKinds: [],
};

const writer = (
  snapshot: unknown,
  version: number | null = 1,
  refundedMinor: number | null = null,
  // The log the fake database answers with. A case about a log of its own passes one; the rest fold
  // the module-level `log`.
  events: any[] = log,
) => {
  const created: any[] = [];
  const updates: any[] = [];
  const db: any = asTransactionHandle({
    orders: {
      findUnique: async (args: any) => {
        const row: Record<string, any> = { stateVersion: version, stateProjection: snapshot, lastEventAt: at, refundedMinor };
        const select = args?.select;
        if (!select) return row;
        const out: Record<string, any> = {};
        for (const [key, wanted] of Object.entries(select)) if (wanted) out[key] = row[key];
        return out;
      },
      updateMany: async (args: any) => {
        updates.push(args);
        return { count: 1 };
      },
    },
    // The helper keys its store by order id, so the seed names the order this spec writes to.
    $runCommandRaw: rawCommandDouble({ o1: version ?? 0 }),
    order_events: {
      findMany: async () => events,
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  });
  return { db, created, updates };
};

// The event this write records, and the log as it stands after it - which is what the healed
// snapshot has to equal.
const packedEvent = { orderId: "o1", seq: 5, kind: "packed", actorType: "seller", at, data: null };
const logWithTheWrite = [...log, packedEvent];

const append = (db: any) =>
  recordOrderEvent(
    db,
    { orderId: "o1", kind: "packed", actorType: "seller", discriminator: "pack-1" } as any,
    { where: { id: "o1", deliveryStatus: "Ordered" }, data: { deliveryStatus: "Packed" } },
  );

it("stamps the log's own answer on a healed row, so the screen does not read a stale snapshot", async () => {
  const { db, updates } = writer(staleSnapshot);
  const out = await append(db);

  // The write healed: the log runs to 3, the row was at 1, so this lands on 5.
  expect(out).toEqual({ count: 1, seq: 5 });
  const written = updates[0].data.stateProjection;
  expect(written.version).toBe(5);

  // The screen's own answer, not an internal field: the snapshot the heal wrote, read the way
  // `orderStateForScreen` reads it, is the same state the log folds to - paid, delivered, and the
  // headline the fold chooses.
  const shown = orderStateForScreen(written, written.version, log as any, null);
  expect(shown).toEqual(deriveOrderState(logWithTheWrite as any));
  expect(shown?.moneyState).toBe("paid");
  expect(shown?.wasDelivered).toBe(true);

  // And the snapshot it folded from said the opposite, which is the whole defect: folding it
  // forward would have stamped Pending and unpaid at 5, and the screen would have believed it.
  const stale = deriveOrderStateFromProjection(staleSnapshot);
  expect(stale.moneyState).toBe("unpaid");
  expect(stale.wasDelivered).toBe(false);
  expect(shown).not.toEqual(stale);
});

it("carries the fields the log never named from the snapshot rather than blanking them", async () => {
  // A problem was reported and a refund recorded through columns that appended no event this log
  // holds. Folding the log alone would answer "no problem, nothing refunded", which is the same
  // kind of wrong as keeping the stale money state.
  const withSilentFields: OrderStateProjection = {
    ...staleSnapshot,
    problemOpen: true,
    problemResolved: false,
    refundedMinor: 250,
  };
  const { db, updates } = writer(withSilentFields);
  await append(db);

  const written = updates[0].data.stateProjection;
  // What the log decided comes from the log...
  expect(written.moneyState).toBe("paid");
  expect(written.wasDelivered).toBe(true);
  // ...and what it never spoke about still comes from the row.
  expect(written.problemOpen).toBe(true);
  expect(written.refundedMinor).toBe(250);
});

it("heals the same way on the writer that records only the event", async () => {
  const { db, updates } = writer(staleSnapshot);
  const out = await recordOrderEventOnly(db, {
    orderId: "o1",
    kind: "packed",
    actorType: "seller",
    discriminator: "pack-1",
  } as any);

  expect(out).toEqual({ count: 1, seq: 5 });
  const written = updates[0].data.stateProjection;
  const shown = orderStateForScreen(written, written.version, log as any, null);
  expect(shown).toEqual(deriveOrderState(logWithTheWrite as any));
  expect(shown?.moneyState).toBe("paid");
  expect(shown?.wasDelivered).toBe(true);
});

it("stamps the row's answer on a healed row whose log never named the figure", async () => {
  // The decision this case exists to hold: a heal stamps the ROW's answer, not the log's. The log
  // here never speaks about the refund figure and the row's column carries 120.00, so a heal that
  // stamped the log's answer would write 0 onto a row whose column holds a real number - the heal
  // manufacturing the exact defect it was called to remove, and worse than the stale snapshot
  // because it looks freshly computed. The provenance is what makes the answer unambiguous.
  const { db, updates } = writer(staleSnapshot, 1, 12_000);
  const out = await append(db);

  expect(out).toEqual({ count: 1, seq: 5 });
  const written = updates[0].data.stateProjection;
  expect(written.refundedMinor).toBe(12_000);
  expect(written.refundedMinorSource).toBe("column");

  // And the screen reading that snapshot answers the same figure with the same provenance, rather
  // than folding to 0 over money that moved.
  const shown = orderStateForScreen(written, written.version, log as any, 12_000);
  expect(shown?.refundedMinor).toBe(12_000);
  expect(shown?.refundedMinorSource).toBe("column");
});

it("stamps the row's answer on a log-only heal too, so neither writer manufactures a zero", async () => {
  // The second writer's heal is the one a fix aimed at the first would miss: `recordOrderEventOnly`
  // has its own fold base and its own seed. The log is silent about the figure here and the row's
  // column holds 120.00, so a heal that stamped the log's answer alone would write 0 over money
  // that moved, at a version the screen trusts.
  const { db, updates } = writer(staleSnapshot, 1, 12_000);
  const out = await recordOrderEventOnly(db, {
    orderId: "o1",
    kind: "packed",
    actorType: "seller",
    discriminator: "pack-1",
  } as any);

  expect(out).toEqual({ count: 1, seq: 5 });
  const written = updates[0].data.stateProjection;
  expect(written.refundedMinor).toBe(12_000);
  expect(written.refundedMinorSource).toBe("column");
});

it("writes the same word the read path folds, when the arm that picks it reads the figure", async () => {
  // `chargeback_won` decides `moneyState` from `refundedMinor` as it stands when the arm runs. A row
  // whose figure came from the column carries that figure in its snapshot, and on the read path the
  // column arrives after the arm has run - so the arm sees the log's own figure. A writer that
  // handed it the snapshot's column figure would answer the same row with a different word, and the
  // snapshot is what every later reader trusts. The two paths are asserted against each other rather
  // than against a literal, because agreeing is the property.
  const placed = [
    { orderId: "o1", seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01"), data: null },
  ];
  const fromTheColumn = { ...staleSnapshot, refundedMinor: 30_000, refundedMinorSource: "column" as const };
  const { db, updates } = writer(fromTheColumn, 1, 30_000, placed);

  const out = await recordOrderEvent(
    db,
    { orderId: "o1", kind: "chargeback_won", actorType: "system", discriminator: "cb-1" } as any,
    { where: { id: "o1" }, data: {} },
  );
  expect(out).toEqual({ count: 1, seq: 2 });

  const written = updates[0].data.stateProjection;
  const read = deriveOrderState(
    [...placed, { orderId: "o1", seq: 2, kind: "chargeback_won", actorType: "system", at, data: null }] as any,
    30_000,
  );
  expect(written.moneyState).toBe(read?.moneyState);
  expect(written.refundedMinor).toBe(read?.refundedMinor);
  expect(written.refundedMinorSource).toBe(read?.refundedMinorSource);
  expect(written.moneyState).toBe("paid");
});

it("keeps the facts the log never determined when it re-reads the base from the log", async () => {
  // The base is re-read from the log for ONE reason: a movement arm must not be handed the column's
  // figure. Everything else the row holds has to survive that, and the log alone cannot answer for a
  // field no event ever determined - a case that is open, a problem a person raised, a commitment
  // made by a path that appends nothing. So the re-read takes the fold's figure and nothing else.
  const placed = [
    { orderId: "o1", seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01"), data: null },
  ];
  const carried = {
    ...staleSnapshot,
    refundedMinor: 30_000,
    refundedMinorSource: "column" as const,
    problemOpen: true,
    caseOpen: true,
    committedMinor: 5_000,
  };
  const { db, updates } = writer(carried, 1, 30_000, placed);

  await recordOrderEvent(
    db,
    { orderId: "o1", kind: "chargeback_won", actorType: "system", discriminator: "cb-9" } as any,
    { where: { id: "o1" }, data: {} },
  );

  const written = updates[0].data.stateProjection;
  // The facts the log never determined are the snapshot's, untouched.
  expect(written.problemOpen).toBe(true);
  expect(written.caseOpen).toBe(true);
  expect(written.committedMinor).toBe(5_000);
  // And the figure is the log's answer with the column's provenance, not a blank.
  expect(written.refundedMinor).toBe(30_000);
  expect(written.refundedMinorSource).toBe("column");
  expect(written.moneyState).toBe("paid");
});
