// The state snapshot on the order row (row: the seller surface folds the log per request).
//
// The writer folds one event into the snapshot the row already carries, inside the same
// updateMany that increments stateVersion, and stamps the snapshot with the version the
// write lands on. A reader uses the snapshot only when that stamp is the row's own
// stateVersion, so a fold taken from a base another writer has since moved refuses itself
// instead of being printed. These tests hold the rules that make that true, and the
// property the snapshot exists for: it is the same function of the same log as the fold the
// screens used to run per request.
import {
  EMPTY_ORDER_STATE,
  ORDER_STATE_FIELD_KEYS,
  orderStateForScreen,
  deriveOrderState,
  deriveOrderStateFromProjection,
  projectOrderState,
  projectionIsCurrent,
  readOrderStateProjection,
  type OrderStateProjection,
} from "../../packages/utils/order-state";
import { recordOrderEvent } from "../../apps/order-service/src/utils/order-events";
import { findProjectionDrift } from "../../apps/order-service/src/utils/order-events-replay";
import { rawCommandDouble } from "../helpers/raw-command";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const placed = { orderId: "order-1", seq: 1, kind: "order_placed", actorType: "buyer", at: new Date("2026-12-01"), data: null };
const packed = { orderId: "order-1", seq: 2, kind: "packed", actorType: "seller", at: new Date("2026-12-02"), data: null };
const shipped = { orderId: "order-1", seq: 3, kind: "shipped", actorType: "seller", at: new Date("2026-12-03"), data: null };
const delivered = { orderId: "order-1", seq: 4, kind: "delivered", actorType: "seller", at: new Date("2026-12-04"), data: null };

// The replay decides what is a fixture by inclusion: a product row carries the session id the
// checkout minted for it, so a row built without one is a row this product could not have written
// and the comparison skips it. Every row here is the product's, so every row carries one.
const PRODUCT_SESSION = "7b0c9f2e-1a4d-4c3b-9f6e-2d5a8c1b0e3f";

describe("the state snapshot", () => {
  it("folds one event into the snapshot the row carries, and stamps the version it lands on", () => {
    const first = projectOrderState(null, placed, 1);
    const second = projectOrderState(first, packed, 2);

    expect(first.version).toBe(1);
    expect(first.status).toBe("pending_payment");
    expect(first.deliveryStatus).toBe("Ordered");
    expect(second.version).toBe(2);
    expect(second.deliveryStatus).toBe("Packed");
  });

  it("is the same fold the screens used to run over the whole log", () => {
    // The property the snapshot exists for: folding event by event into the row, then
    // reading the row, answers what folding the log at read time answers. If these two
    // ever disagree the seller surface and the replay check are looking at different
    // orders, which is the drift this column is meant to end.
    const folded = [placed, packed, shipped].reduce(
      (state, event) => projectOrderState(state, event, event.seq),
      null as OrderStateProjection | null,
    );

    expect(deriveOrderStateFromProjection(folded!)).toEqual(
      deriveOrderState([placed, packed, shipped] as any),
    );
  });

  it("folds the order's own log when the snapshot on the row is a shape this build cannot read", async () => {
    // A Json column enforces no shape: an older build's snapshot, a hand edit or a partial
    // write all arrive here. Folding from the identity would stamp a one-event state at the
    // row's own version, which every reader then accepts - a page showing the creation
    // event instead of the order's history. So the writer reads the log and folds that.
    const row: any = { id: "order-1", sessionId: PRODUCT_SESSION, status: "pending_payment", stateVersion: 3, stateProjection: { version: 3, moneyState: "wat" } };
    const { db, writes } = writerDb(row, [placed, packed, shipped]);

    await recordOrderEvent(db, { orderId: "order-1", kind: "delivered", actorType: "seller", discriminator: "deliver-1" } as any, {
      where: { id: "order-1", status: "pending_payment" },
      data: { deliveryStatus: "Delivered" },
    });

    // The whole history is in the snapshot: the steps the log recorded, then this event.
    expect(writes[0].data.stateProjection).toEqual({
      ...EMPTY_ORDER_STATE,
      status: "pending_payment",
      deliveryStatus: "Delivered",
      paymentTerms: "prepaid",
      wasDelivered: true,
      version: 4,
    });
    expect(db.order_events.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { orderId: "order-1" } }));
  });

  it("refuses a snapshot written before the ending field existed, and reads the ending from the log", () => {
    // The mirror of the case below, for the field this slice adds. Every row cancelled before
    // it deployed carries a snapshot with no `wasCancelled`, and nothing rewrites those rows -
    // so this arm is what keeps them reading as cancelled: the snapshot is refused, the log is
    // folded instead, and the fold sets the fact. Answering false here instead would print a
    // cancelled order as confirmed, which is the same lie the delivery field's arm prevents.
    const cancelled = { ...placed, seq: 2, kind: "cancelled", actorType: "buyer", at: new Date("2026-12-05") };
    const current = projectOrderState(projectOrderState(null, placed, 1), cancelled, 2) as any;
    const { wasCancelled, ...withoutTheField } = current;
    expect(wasCancelled).toBe(true);
    expect(readOrderStateProjection(withoutTheField)).toBeNull();

    // And the fallback answers with the ending, from the log the row still carries.
    const state = orderStateForScreen(withoutTheField, 2, [placed, cancelled] as any, null);
    expect(state?.wasCancelled).toBe(true);
    expect(state?.status).toBe("Cancelled");
  });

  it("lists every field a snapshot carries, so a heal cannot carry one forward and drop another", () => {
    // The list is what a merge walks, and it is written out rather than derived, so the type is the
    // only thing that can tell it when it is short. `committedMinor` was added to `OrderStateFields`
    // and not to the list: the field would have existed, the fold would have computed it, and every
    // heal that carries the log-silent fields forward would have dropped it. Read against the state
    // shape, this is the check that makes the next one red instead.
    expect([...ORDER_STATE_FIELD_KEYS].sort()).toEqual(Object.keys(EMPTY_ORDER_STATE).sort());
    expect(ORDER_STATE_FIELD_KEYS).toContain("committedMinor");
  });

  it("refuses a snapshot that does not carry the committed figure, and answers from the log instead", async () => {
    // The rule the guard's own comment names, and until now the one branch in it nothing drove:
    // `wasDelivered` and `wasCancelled` above are refused when absent, and `committedMinor` is the
    // same rule with a different meaning - absent says the snapshot never asked, null says no
    // figure was priced. Deleting both arms of that guard left the rest of this file green, which
    // is the state a reader branch must not be in: it decides whether every snapshot written
    // before this deploy is readable at all.
    const committed = {
      orderId: "order-1",
      seq: 5,
      kind: "refund_committed",
      actorType: "seller",
      at: new Date("2026-12-05"),
      data: { amountMinor: 15_000, window: "pending" },
    };
    const current = projectOrderState(null, committed as any, 1) as any;
    expect(current.committedMinor).toBe(15_000);

    // Absent: unreadable. Null rather than zero, because zero is a figure and this is not one.
    const { committedMinor, ...withoutTheField } = current;
    expect(readOrderStateProjection(withoutTheField)).toBeNull();

    // Present but not a figure: the same refusal. A string here would reach the reader as money.
    expect(readOrderStateProjection({ ...current, committedMinor: "15000" })).toBeNull();

    // And the cost the guard's comment states, measured rather than asserted: the reader re-folds
    // the row's own log and the figure survives, which is what makes refusing the snapshot safe.
    const state = orderStateForScreen(withoutTheField, 1, [committed] as any, null);
    expect(state?.committedMinor).toBe(15_000);
  });

  it("refuses a snapshot that is valid in every field except the one this build added", async () => {
    // The shape every row written before the delivery field existed carries: every field the
    // validator knew about, and nothing about the delivery. The other unreadable case in this
    // file uses a moneyState the validator rejects outright, so it exercises a different arm -
    // if this arm answered false instead of null, that row would be accepted and a delivered
    // order would print as never delivered, which is the lie this cut exists to prevent.
    const current = projectOrderState(null, delivered, 4) as any;
    const { wasDelivered, ...withoutTheField } = current;
    expect(wasDelivered).toBe(true);
    expect(readOrderStateProjection(withoutTheField)).toBeNull();

    const row: any = { id: "order-1", sessionId: PRODUCT_SESSION, status: "Paid", stateVersion: 4, stateProjection: withoutTheField };
    const { db, writes } = writerDb(row, [placed, packed, shipped, delivered]);

    await recordOrderEvent(db, { orderId: "order-1", kind: "cancelled", actorType: "buyer", discriminator: "cancel-1" } as any, {
      where: { id: "order-1", status: "Paid" },
      data: { status: "Cancelled", deliveryStatus: "Cancelled" },
    });

    // Folded from the log, so the delivery the old snapshot never recorded survives - and
    // now it survives in the column too, because a cancellation no longer overwrites the
    // step. Both facts are in the snapshot: where the parcel got to, and that the order ended.
    expect(writes[0].data.stateProjection).toEqual(
      expect.objectContaining({
        status: "Cancelled",
        deliveryStatus: "Delivered",
        wasDelivered: true,
        wasCancelled: true,
        committedMinor: null,
        totalMinor: null,
      }),
    );
    expect(db.order_events.findMany).toHaveBeenCalled();
  });

  it("starts from the identity when the row has no events at all", async () => {
    // Creation: the row is written with its first state and this is the event that says so,
    // so there is no history to read and no query to make. A row with no events and an
    // unreadable snapshot is still the identity's, and the stamp says what it is worth.
    const row: any = { id: "order-1", sessionId: PRODUCT_SESSION, status: "pending_payment", stateVersion: 0, stateProjection: null };
    const { db, writes } = writerDb(row, []);

    await recordOrderEvent(db, { orderId: "order-1", kind: "packed", actorType: "seller", discriminator: "pack-1" } as any, {
      where: { id: "order-1", status: "pending_payment" },
      data: { deliveryStatus: "Packed" },
    });

    expect(writes[0].data.stateProjection).toEqual({
      ...EMPTY_ORDER_STATE,
      deliveryStatus: "Packed",
      version: 1,
    });
    // The writer asks the log one thing before it appends: the highest `seq` it already
    // carries, so a row whose version is behind its log takes the log's next number instead
    // of one the log already holds. A row with no events answers 0 and the version stays the
    // one the increment produced.
    expect(db.order_events.findMany).toHaveBeenCalledTimes(1);
    // Asserted on the number the append took, not on the shape of the read that produced it:
    // a row with no events answers 0, so the log's next number is the increment's - 1 - and
    // that is the fact this case is about. Pinning the query's own arguments instead makes
    // every change to how the log is read a change to this case, which is not what it is for.
    expect(db.order_events.create).toHaveBeenCalledTimes(1);
    expect((db.order_events.create.mock.calls[0] as any[])[0].data.seq).toBe(1);
  });

  it("is current only when its stamp is the row's own stateVersion", () => {
    const snapshot = projectOrderState(null, placed, 1);

    expect(projectionIsCurrent(snapshot, 1)).toBe(true);
    // A second writer landed after this fold was taken: the stamp is behind the row.
    expect(projectionIsCurrent(snapshot, 2)).toBe(false);
    // A row with no log has no fold to have cached.
    expect(projectionIsCurrent(snapshot, 0)).toBe(false);
    expect(projectionIsCurrent(null, 1)).toBe(false);
    expect(projectionIsCurrent({ version: 1 }, 1)).toBe(false);
  });

  it("keeps a kind this build cannot read as a fact, so the status block can say it is behind", () => {
    const next = projectOrderState(null, { orderId: "order-1", seq: 1, kind: "from_the_future", actorType: "system", at: new Date(), data: null } as any, 1);

    expect(next.unknownKinds).toEqual(["from_the_future"]);
    // Still current: the snapshot is the truth about the log, and the unknown kind is what
    // makes the page say the record may be behind rather than print a settled status.
    expect(projectionIsCurrent(next, 1)).toBe(true);
  });
});

describe("what a screen gets", () => {
  const log = [placed, packed] as any;

  it("answers from the snapshot when its stamp is the row's version", () => {
    const snapshot = projectOrderState(null, placed, 2);
    const state = orderStateForScreen(snapshot, 2, log, null);

    // The snapshot says nothing about the packing, and it is the answer: the row is at
    // version 2 and the snapshot claims to be that fold. This is the path the seller
    // surface reads, so a snapshot being preferred is the behaviour under test.
    expect(state!.deliveryStatus).toBe("Ordered");
  });

  it("answers from the log when the snapshot is stale, absent, or unreadable", () => {
    for (const stored of [projectOrderState(null, placed, 1), null, { version: 2 }, "nonsense"]) {
      const state = orderStateForScreen(stored, 2, log, null);
      expect(state!.deliveryStatus).toBe("Packed");
    }
  });

  it("answers null for a row with no log and no usable snapshot", () => {
    expect(orderStateForScreen(null, 0, [], null)).toBeNull();
  });
});

const writerDb = (row: any, log: any[] = []) => {
  const writes: any[] = [];
  // The version the write lands on: the row's own, plus one. Seeded from `row.stateVersion`, because
  // the cases here build rows at 0, 3 and 4 and the writer compares its reply against the number the
  // row it claimed carries.
  const orderVersions = new Map<string, number>();
  const versionMove = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (orderVersions.get(String(orderId)) ?? Number(row.stateVersion ?? 0)) + 1;
    orderVersions.set(String(orderId), next);
    // The row follows the write, once. The typed claim above does not set `stateVersion` on this
    // path - the case below asserts that - so this raw move is the only thing that moves it, which
    // is what the server does. Bumping it in both places counted one write twice, and the writer's
    // guard caught the arithmetic rather than a race.
    row.stateVersion = next;
    return { value: { stateVersion: next }, ok: 1 };
  };
  const db = asTransactionHandle({
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: {
      // The row's own log, which the writer reads when its snapshot is a shape this build
      // cannot read. Empty unless a case says otherwise: a row with no events has no
      // history to fold and the identity is its whole log.
      findMany: jest.fn(async () => log),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async () => ({})),
    },
    orders: {
      findUnique: jest.fn(async () => ({ stateVersion: row.stateVersion, stateProjection: row.stateProjection })),
      updateMany: jest.fn(async (args: any) => {
        writes.push(args);
        const matches = Object.entries(args.where).every(
          ([key, value]: any) => (row as any)[key] === value,
        );
        if (!matches) return { count: 0 };
        row.stateProjection = args.data.stateProjection;
        return { count: 1 };
      }),
    },
  });
  return { db, writes };
};

describe("the writer", () => {
  it("writes the snapshot in the same updateMany as the version, stamped at the version it lands on", async () => {
    const row: any = { id: "order-1", status: "pending_payment", stateVersion: 1, stateProjection: projectOrderState(null, placed, 1) };
    const { db, writes } = writerDb(row);

    await recordOrderEvent(db, { orderId: "order-1", kind: "packed", actorType: "seller", discriminator: "pack-1" } as any, {
      where: { id: "order-1", status: "pending_payment" },
      data: { deliveryStatus: "Packed" },
    });

    // One typed write carries the claim, the caller's columns and the snapshot; the version
    // column moves in one server-side statement of its own, because the expression that makes it
    // total - `$add [{ $ifNull: ["$stateVersion", 0] }, 1]` - cannot be written through the typed
    // client. What the snapshot claims to have been taken at is still the number the event took,
    // asserted below, and this is the positive control that exactly one version move was issued.
    expect(writes).toHaveLength(1);
    expect(writes[0].data.stateVersion).toBeUndefined();
    expect(
      db.$runCommandRaw.mock.calls
        .map((call: any[]) => call[0])
        .filter((command: any) => command?.findAndModify === "orders"),
    ).toHaveLength(1);
    expect(writes[0].data.stateProjection).toEqual({
      ...EMPTY_ORDER_STATE,
      status: "pending_payment",
      deliveryStatus: "Packed",
      paymentTerms: "prepaid",
      version: 2,
    });
    expect(row.stateVersion).toBe(2);
    expect(projectionIsCurrent(row.stateProjection, row.stateVersion)).toBe(true);
  });

  it("stamps a fold taken from a stale base one behind the row, and the reader refuses it", async () => {
    // Two writers read the same version. The second lands at version 2 having folded from
    // version 1, so its snapshot claims version 2 as well - and it is wrong about the
    // event it never saw. The stamp cannot catch that on its own, which is why the replay
    // check compares the snapshot to the log; what the stamp does catch is the case below,
    // where the row moved past the version this fold was taken at.
    const row: any = { id: "order-1", stateVersion: 1, stateProjection: projectOrderState(null, placed, 1) };
    const { db } = writerDb(row);
    const staleBase = row.stateProjection;

    await recordOrderEvent(db, { orderId: "order-1", kind: "packed", actorType: "seller", discriminator: "pack-1" } as any, {
      where: { id: "order-1" },
      data: {},
    });
    // The row is at 2 now; a fold that started from the version-1 snapshot and never landed
    // is still stamped 1.
    expect(projectionIsCurrent(staleBase, row.stateVersion)).toBe(false);
  });

  it("records nothing when the claim misses", async () => {
    const row: any = { id: "order-1", status: "cancelled", stateVersion: 3, stateProjection: null };
    const { db, writes } = writerDb(row);

    const result = await recordOrderEvent(db, { orderId: "order-1", kind: "packed", actorType: "seller", discriminator: "pack-2" } as any, {
      where: { id: "order-1", status: "paid" },
      data: { deliveryStatus: "Packed" },
    });

    expect(result).toEqual({ count: 0, seq: null });
    expect(writes[0].data.stateProjection).toBeDefined();
    // The claim carried the snapshot, but the write it belonged to did not happen, so the
    // row keeps the version and the snapshot it had.
    expect(row.stateVersion).toBe(3);
    expect(row.stateProjection).toBeNull();
    expect(db.order_events.create).not.toHaveBeenCalled();
  });
});

const replayDb = (orders: any[], events: any[]) => ({
  orders: { findMany: jest.fn(async () => orders) },
  $runCommandRaw: rawCommandDouble(),
  order_events: { findMany: jest.fn(async () => events) },
});

describe("the replay check, with a snapshot on the row", () => {
  it("names a snapshot that disagrees with the log it claims to have folded", async () => {
    const log = [placed, packed];
    const snapshot = { ...projectOrderState(null, placed, 2), deliveryStatus: "Shipped" };
    const result = await findProjectionDrift(
      replayDb([{ id: "order-1", sessionId: PRODUCT_SESSION, status: "pending_payment", deliveryStatus: "Packed", stateVersion: 2, stateProjection: snapshot }], log),
      {},
    );

    const finding = result.findings.find((entry) => entry.kind === "projection-disagrees");
    expect(finding).toBeDefined();
    expect(finding!.detail).toContain("deliveryStatus");
    expect(finding!.detail).toContain("Shipped");
    expect(finding!.detail).toContain("Packed");
  });

  it("names a snapshot taken at another position as stale rather than as drift", async () => {
    // The reader already refuses this one, so it is not a wrong state on a screen: it is a
    // cache at another position, and the finding says which.
    const log = [placed, packed];
    const result = await findProjectionDrift(
      replayDb(
        [{ id: "order-1", sessionId: PRODUCT_SESSION, status: "pending_payment", deliveryStatus: "Packed", stateVersion: 2, stateProjection: projectOrderState(null, placed, 1) }],
        log,
      ),
      {},
    );

    const stale = result.findings.find((entry) => entry.kind === "projection-stale");
    expect(stale).toBeDefined();
    expect(stale!.detail).toContain("taken at version 1");
    expect(result.findings.some((entry) => entry.kind === "projection-disagrees")).toBe(false);
  });

  it("says nothing about a row with no snapshot, which is every row written before the column", async () => {
    const result = await findProjectionDrift(
      replayDb([{ id: "order-1", sessionId: PRODUCT_SESSION, status: "pending_payment", deliveryStatus: "Packed", stateVersion: 2, stateProjection: null }], [placed, packed]),
      {},
    );

    expect(result.findings).toEqual([]);
    expect(result.compared).toBe(1);
  });
});

describe("the replay check watches the committed figure the fold now carries", () => {
  it("names a snapshot whose committed figure disagrees with the log", async () => {
    // The field is only watched because the comparison names it. A field the list omits is a field
    // with no drift detection, and the snapshot is what a reader serves instead of folding.
    const committed = { orderId: "order-1", seq: 2, kind: "refund_committed", actorType: "system", at: new Date("2026-12-02"), data: { amountMinor: 15_000 } };
    const log = [placed, committed];
    const honest = projectOrderState(null, committed as any, 2);
    const snapshot = { ...honest, committedMinor: 9_000 };
    const result = await findProjectionDrift(
      replayDb(
        [{ id: "order-1", sessionId: PRODUCT_SESSION, status: "pending_payment", deliveryStatus: "Packed", stateVersion: 2, stateProjection: snapshot }],
        log,
      ),
      {},
    );

    const finding = result.findings.find(
      (entry) => entry.kind === "projection-disagrees" && entry.detail.includes("committedMinor"),
    );
    expect(finding).toBeDefined();
    expect(finding!.detail).toContain("9000");
    expect(finding!.detail).toContain("15000");
  });

  it("counts that disagreement as a contradiction rather than as a structural finding", async () => {
    // The line an operator reads splits findings three ways. A snapshot saying a different figure
    // from the log is the drift this check exists for, so it belongs in the count that says so -
    // otherwise the field is compared and the number in front of the sentence stays silent.
    const { summariseReplayFindings } = require("../../apps/order-service/src/utils/order-events-replay");
    const summary = summariseReplayFindings({
      orders: 1,
      compared: 1,
      findings: [
        {
          orderId: "order-1",
          kind: "projection-disagrees",
          column: "9000",
          derived: "15000",
          detail: "the state snapshot says committedMinor 9000 and the log says 15000",
          lastEvent: null,
        },
      ],
      heals: 0,
      excludedFixtures: 0,
      excludedOver: 0,
    } as any);

    expect(summary.contradicting).toBe(1);
    expect(summary.structural).toBe(0);
  });
});
