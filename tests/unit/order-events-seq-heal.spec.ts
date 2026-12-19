// An append takes a number the log already holds when the row's version is behind its log.
//
// The writer's `seq` is read as the row's `stateVersion` after the increment (order-events.ts
// :276, :319), and the index on (orderId, seq) is not unique - so a row whose log runs past its
// version gets a duplicate seq written beside the event already there, silently, and the nightly
// read then reports the chain it broke. Two live shapes reach it: a clone seeded from ORD-1089
// (log 1,2,3 under stateVersion 1) and, on a live stack, the buyer's own cancel on a row whose
// version and log had drifted (the cancel appended a second `cancelled` at seq 2 beside the
// `payment_settled` already at 2).
//
// The write now takes max(version after the increment, log's highest + 1), and when that is the
// log's number it moves `stateVersion` to it in the same update: the version, the snapshot's
// stamp and the appended row are one number. The heal records its own row first, so the log
// stays continuous and the nightly read can count the heals.
// "Lane note 1" is this lane's own label, not a register row: it is the heal pin on an absent
// lastEventAt. The register has no row for it yet, and a bare "row N" here would read as one.
import { recordOrderEvent, recordOrderEventOnly, SEQ_HEALED_KIND } from "../../apps/order-service/src/utils/order-events";
import { summariseReplayFindings } from "../../apps/order-service/src/utils/order-events-replay";
import { rawCommandDouble } from "../helpers/raw-command";

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const writer = (log: { seq: number }[], version: number | null, lastEventAt: Date | null = null) => {
  const created: any[] = [];
  const updates: any[] = [];
  // One number per order: the row carries `version`, so the write lands on the next one, and the
  // writer compares its reply against the row it claimed.
  const orderVersions = new Map<string, number>();
  const db: any = asTransactionHandle({
    orders: {
      // The select is honoured, because it is the thing being measured: a double that returned
      // every field whatever was asked for kept this case green with the select reverted, which
      // is exactly the shape a reader would delete the word on.
      findUnique: async (args: any) => {
        const row: Record<string, any> = { stateVersion: version, stateProjection: null, lastEventAt };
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
    $runCommandRaw: jest.fn(async (command: any) => {
      const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
      const next = (orderVersions.get(String(orderId)) ?? Number(version ?? 0)) + 1;
      orderVersions.set(String(orderId), next);
      return { value: { stateVersion: next }, ok: 1 };
    }),
    order_events: {
      // The writer asks for the log newest-first; the double answers in that order.
      findMany: async () => log,
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  });
  return { db, created, updates };
};

const append = (db: any) =>
  recordOrderEvent(
    db,
    { orderId: "o1", kind: "packed", actorType: "seller", discriminator: "pack-1" } as any,
    { where: { id: "o1", deliveryStatus: "Ordered" }, data: { deliveryStatus: "Packed" } },
  );

it("takes the log's next number and moves the version to it when the log runs past the version", async () => {
  const { db, created, updates } = writer([{ seq: 3 }], 1);

  const out = await append(db);

  // The version is set, not incremented, and the snapshot is stamped with the same number the
  // appended row carries: one number in three places.
  expect(updates[0].data.stateVersion).toEqual({ set: 5 });
  expect(updates[0].data.stateProjection.version).toBe(5);
  expect(out).toEqual({ count: 1, seq: 5 });
  // The heal records itself first, at the log's next free number, so the chain has no hole.
  expect(created.map((row) => ({ seq: row.seq, kind: row.kind }))).toEqual([
    { seq: 4, kind: SEQ_HEALED_KIND },
    { seq: 5, kind: "packed" },
  ]);
  expect(created[0].data).toEqual({ from: 1, logHighest: 3 });
  // The claim carries the caller's terms plus the write's own timestamp, pinned in both the
  // shapes that field can hold: a value, or absent. `stateVersion` cannot carry this pin - it
  // would be sent as `0` against a row holding null and match nothing - and `lastEventAt: null`
  // alone was the same defect one field over, because an absent field is not a null one (lane
  // note 1). The double here answers every update, so the shape is what this case asserts; the
  // matching itself is pinned below, against a double that models absent and null apart.
  expect(updates[0].where).toEqual({
    id: "o1",
    deliveryStatus: "Ordered",
    AND: [{ OR: [{ lastEventAt: null }, { lastEventAt: { isSet: false } }] }],
  });
});

it("keeps the ordinary append exactly as it was: the increment's own number, no heal row", async () => {
  const { db, created, updates } = writer([{ seq: 1 }], 1);

  const out = await append(db);

  // The claim no longer carries the version: it moves in its own raw statement, on the server,
  // where `$ifNull` can make a missing one count as zero. The number the event took is the
  // projection's own version, asserted below, and this is the positive control for the raw
  // command being issued exactly once on an ordinary append.
  expect(updates[0].data.stateVersion).toBeUndefined();
  expect(
    db.$runCommandRaw.mock.calls
      .map((call: any[]) => call[0])
      .filter((command: any) => command?.findAndModify === "orders"),
  ).toHaveLength(1);
  expect(updates[0].data.stateProjection.version).toBe(2);
  expect(updates[0].where).toEqual({ id: "o1", deliveryStatus: "Ordered" });
  expect(out).toEqual({ count: 1, seq: 2 });
  expect(created.map((row) => ({ seq: row.seq, kind: row.kind }))).toEqual([{ seq: 2, kind: "packed" }]);
});

it("heals a log that is ahead by more than one, without leaving a hole behind", async () => {
  const { db, created } = writer([{ seq: 9 }], 2);

  const out = await append(db);

  expect(out).toEqual({ count: 1, seq: 11 });
  expect(created.map((row) => row.seq)).toEqual([10, 11]);
});

// A heal is not a finding, but it is not silence either: the nightly line says how many rows
// were repaired, because a version nobody could believe is exactly what this cut is about.
it("says how many logs the replay found healed, and says nothing when it found none", () => {
  const replay = (heals: number) => ({ orders: 0, excludedFixtures: 0, compared: 0, findings: [], heals });
  expect(summariseReplayFindings(replay(3), 10).summary).toContain("3 log(s) healed to their version");
  expect(summariseReplayFindings(replay(0), 10).summary).not.toContain("healed");
  expect(summariseReplayFindings(replay(3), 10).heals).toBe(3);
});

// The row the live verifier measured: no stateVersion at all, one event in its log, and a money
// write that has to land. The first shape of this cut pinned the heal's claim with the literal 0,
// which matches nothing on a row whose field is absent - the guarded update dropped the caller's
// write while the caller recorded that it had happened, and the chargeback win on that row left
// refundStatus "disputed" with no event beside it.
it("lands the write on a row that carries no version at all, with no version claim to mis-match", async () => {
  const { db, created, updates } = writer([{ seq: 1 }], null);

  const out = await append(db);

  // The write lands, pinned on the timestamp rather than on the version, which the client would
  // send as `0` and which matches no document holding null. The timestamp is pinned in both the
  // shapes the field can hold: a value, or absent (lane note 1).
  expect(updates[0].where).toEqual({
    id: "o1",
    deliveryStatus: "Ordered",
    AND: [{ OR: [{ lastEventAt: null }, { lastEventAt: { isSet: false } }] }],
  });
  // The numbering still heals: the log keeps its one event and gains the marker and the fact.
  expect(out).toEqual({ count: 1, seq: 3 });
  expect(updates[0].data.stateVersion).toEqual({ set: 3 });
  expect(created.map((row) => ({ seq: row.seq, kind: row.kind }))).toEqual([
    { seq: 2, kind: SEQ_HEALED_KIND },
    { seq: 3, kind: "packed" },
  ]);
  expect(created[0].data).toEqual({ from: null, logHighest: 1 });
});

// A double that applies the claim instead of answering `count: 1` whatever it is asked. This is
// the shape that would have caught the lost write: `count: 0` means "another writer got there"
// to every caller, and a filter that can never match returns the same zero, so a double that
// never evaluates the filter cannot tell a refusal from a write that vanished.
it("writes through a claim that is actually applied to the row it will match", async () => {
  const row: Record<string, any> = { id: "o1", deliveryStatus: "Ordered" }; // no stateVersion at all
  const created: any[] = [];
  // Mongo's rules, including the two the heal's pin now uses: `AND`/`OR` lists, and `isSet`
  // for a field that may never have been written. A double that skipped them would answer
  // "matched" for a clause it never read, which is the failure this case exists to refuse.
  const matches = (where: Record<string, any>): boolean =>
    Object.entries(where).every(([key, want]: [string, any]) => {
      if (key === "AND") return (want as any[]).every(matches);
      if (key === "OR") return (want as any[]).some(matches);
      if (want === null) return row[key] === null || row[key] === undefined;
      if (want && typeof want === "object" && "isSet" in want) {
        return want.isSet ? key in row : !(key in row);
      }
      return row[key] === want;
    });
  const db: any = asTransactionHandle({
    orders: {
      findUnique: async () => ({ stateVersion: row.stateVersion ?? null, stateProjection: null }),
      updateMany: async (args: any) => {
        if (!matches(args.where)) return { count: 0 };
        // Apply the update operators rather than the raw payload: a double that assigns
        // `{ set: 3 }` into the row is not standing in for the write it claims to model.
        for (const [key, value] of Object.entries(args.data)) {
          if (value && typeof value === "object" && "set" in (value as any)) row[key] = (value as any).set;
          else if (value && typeof value === "object" && "increment" in (value as any))
            row[key] = Number(row[key] ?? 0) + Number((value as any).increment);
          else row[key] = value;
        }
        return { count: 1 };
      },
    },
    $runCommandRaw: rawCommandDouble(),
    order_events: {
      findMany: async () => [{ seq: 1 }],
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  });

  const out = await append(db);

  // The claim matched a row with no version, so the write landed rather than vanishing.
  expect(out).toEqual({ count: 1, seq: 3 });
  expect(created.map((entry) => entry.seq)).toEqual([2, 3]);
  // And the row is left at the number the log's head now carries.
  expect(row.stateVersion).toBe(3);

  // The double is load-bearing, not decorative: a claim that cannot match answers 0 and the
  // caller sees a miss, which is what every caller already reads as "another writer got there".
  // Without this half, deleting the double's evaluation changes nothing and the case proves
  // only that the writer calls updateMany.
  const before = created.length;
  const missed = await recordOrderEvent(
    db,
    { orderId: "o1", kind: "shipped", actorType: "seller", discriminator: "ship-1" } as any,
    { where: { id: "o1", deliveryStatus: "Cancelled" }, data: { deliveryStatus: "Shipped" } },
  );
  expect(missed).toEqual({ count: 0, seq: null });
  expect(created.length).toBe(before);
  expect(row.deliveryStatus).toBe("Packed");
});

// The case the diagnostic branch ran on the live row. The stored value is BSON null and the
// client decodes it to the schema default, so the writer sees 0 - it cannot tell "no version"
// from "version 0", which is why the fix cannot be a pin at all. The write must land, the log
// must stay continuous, and the row must end on the number its log's head carries.
it("lands the win's write on a row whose stored version is null, seen by the client as zero", async () => {
  const { db, created, updates } = writer([{ seq: 1 }], 0);

  const out = await append(db);

  expect(out).toEqual({ count: 1, seq: 3 });
  // The pin is the timestamp, not the version: `0` would match no document holding null. And it
  // is pinned in both shapes the field can hold, so a row that never carried one still matches.
  expect(updates[0].where).toEqual({
    id: "o1",
    deliveryStatus: "Ordered",
    AND: [{ OR: [{ lastEventAt: null }, { lastEventAt: { isSet: false } }] }],
  });
  expect(updates[0].data.stateVersion).toEqual({ set: 3 });
  expect(created.map((row) => ({ seq: row.seq, kind: row.kind }))).toEqual([
    { seq: 2, kind: SEQ_HEALED_KIND },
    { seq: 3, kind: "packed" },
  ]);
});

// The pin earns its keep only if it can miss. A writer that moved the row between the read and
// this claim - here, by touching `lastEventAt` - must make the heal miss rather than stamp a
// version and a snapshot over work it never read.
it("misses rather than overwrites when the row's lastEventAt moved between the read and the write", async () => {
  const readAt = new Date("2026-12-01T10:00:00Z");
  const movedTo = new Date("2026-12-01T10:00:01Z");
  const row: Record<string, any> = { id: "o1", deliveryStatus: "Ordered", lastEventAt: readAt };
  const created: any[] = [];
  let updated = 0;
  const matches = (where: Record<string, any>) =>
    Object.entries(where).every(([key, want]) =>
      want === null ? row[key] === null || row[key] === undefined : +row[key] === +want || row[key] === want,
    );
  const db: any = asTransactionHandle({
    orders: {
      findUnique: async () => ({ stateVersion: 0, stateProjection: null, lastEventAt: readAt }),
      updateMany: async (args: any) => {
        // Another writer lands between the read above and this write.
        row.lastEventAt = movedTo;
        if (!matches(args.where)) return { count: 0 };
        updated += 1;
        return { count: 1 };
      },
    },
    $runCommandRaw: rawCommandDouble(),
    order_events: {
      findMany: async () => [{ seq: 1 }],
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  });

  const out = await append(db);

  expect(out).toEqual({ count: 0, seq: null });
  expect(updated).toBe(0);
  expect(created).toHaveLength(0);
  expect(row.lastEventAt).toBe(movedTo);
});

// ---------------------------------------------------------------------------
// Lane note 1: the heal's pin, measured against a double that keeps absent and null apart.
//
// The database distinguishes a field that was never written from one written as null, and the
// six-shape defect this repository keeps meeting is a filter that treats them as one. Prisma
// sends `null` as a match on the BSON null, so a pin of `lastEventAt: null` matched nothing on a
// row whose field was absent - the update returned 0, sent no update at all, and the caller's
// write was dropped while it recorded that it had happened.
// ---------------------------------------------------------------------------

/** A stored order row: `lastEventAt` a date, null, or absent, with Mongo's matching rules. */
const stored = (row: { id: string; deliveryStatus?: string; lastEventAt?: Date | null }) => {
  const doc: Record<string, any> = { ...row };
  const matches = (where: any): boolean => {
    for (const [key, cond] of Object.entries(where)) {
      if (key === "AND") {
        if (!(cond as any[]).every(matches)) return false;
        continue;
      }
      if (key === "OR") {
        if (!(cond as any[]).some(matches)) return false;
        continue;
      }
      if (key === "lastEventAt") {
        const present = "lastEventAt" in doc;
        if (cond === null) {
          // A null filter matches the BSON null only. Absent is not null.
          if (!present || doc.lastEventAt !== null) return false;
          continue;
        }
        if (cond && typeof cond === "object" && "isSet" in cond) {
          if ((cond as any).isSet ? !present : present) return false;
          continue;
        }
        if (!(doc.lastEventAt instanceof Date)) return false;
        if (doc.lastEventAt.getTime() !== new Date(cond as any).getTime()) return false;
        continue;
      }
      if (doc[key] !== cond) return false;
    }
    return true;
  };
  const updates: any[] = [];
  const created: any[] = [];
  const db: any = asTransactionHandle({
    orders: {
      findUnique: async () => ({
        stateVersion: 1,
        stateProjection: null,
        // What the writer reads: absent reads as undefined, null as null.
        lastEventAt: "lastEventAt" in doc ? doc.lastEventAt : undefined,
      }),
      updateMany: async (args: any) => {
        updates.push(args);
        return { count: matches(args.where) ? 1 : 0 };
      },
    },
    $runCommandRaw: rawCommandDouble(),
    order_events: {
      findMany: async () => [{ seq: 3 }],
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  });
  db.orders.__row = doc;
  return { db, updates, created };
};

it("appends on a row whose lastEventAt was never written (lane note 1)", async () => {
  // The shape the verifier measured: a log ahead of the version and no lastEventAt at all. The
  // old pin was `lastEventAt: null`, which matches nothing on this row, so the update returned 0
  // and the event was never appended - the caller recorded a write that did not happen.
  const { db, created } = stored({ id: "o1", deliveryStatus: "Ordered" });

  const out = await append(db);

  expect(out).toEqual({ count: 1, seq: 5 });
  expect(created.map((row) => ({ seq: row.seq, kind: row.kind }))).toEqual([
    { seq: 4, kind: SEQ_HEALED_KIND },
    { seq: 5, kind: "packed" },
  ]);
});

it("still appends on a row that does carry a lastEventAt, and pins it to the value it read", async () => {
  // The control: the pin is unchanged where the field holds a value, so a row written by this
  // module behaves exactly as it did.
  const at = new Date("2026-12-10T09:00:00Z");
  const { db, updates, created } = stored({ id: "o1", deliveryStatus: "Ordered", lastEventAt: at });

  const out = await append(db);

  expect(updates[0].where).toEqual({ id: "o1", deliveryStatus: "Ordered", lastEventAt: at });
  expect(out).toEqual({ count: 1, seq: 5 });
  expect(created).toHaveLength(2);
});

it("still refuses a genuine concurrent write: the row moves and the matcher decides (lane note 1)", async () => {
  // The same half the fix must not lose, asked the way the case above cannot be: the row moves
  // inside the double, between the read and the write, and the double's own matcher decides. So
  // this fails for the pin's reason - drop the pin and it appends - rather than because a stubbed
  // `updateMany` answered 0 whatever it was sent.
  const at = new Date("2026-12-10T09:00:00Z");
  const movedTo = new Date("2026-12-10T09:00:01Z");
  const { db, created } = stored({ id: "o1", deliveryStatus: "Ordered", lastEventAt: at });
  const apply = db.orders.updateMany;
  db.orders.updateMany = async (args: any) => {
    // Another writer lands between the read and this write.
    db.orders.__row.lastEventAt = movedTo;
    return apply(args);
  };

  const out = await append(db);

  expect(out).toEqual({ count: 0, seq: null });
  expect(created).toEqual([]);
});

it("the double itself refuses a pin the row does not satisfy (its own fidelity)", async () => {
  // Without this, the absent-row case above proves nothing: a double that answered a constant
  // count 1 keeps all eleven green while the pin it is meant to measure could be anything. So
  // the double is asked directly for the answer that must be 0, and for the one that must be 1.
  const at = new Date("2026-12-10T09:00:00Z");
  const { db } = stored({ id: "o1", deliveryStatus: "Ordered", lastEventAt: at });

  // A pin on a value the row does not hold misses.
  expect(await db.orders.updateMany({ where: { id: "o1", lastEventAt: new Date("2026-12-10T09:00:01Z") } })).toEqual({ count: 0 });
  // The unset clause on a row that does hold one misses too: this is the arm the absent-row case
  // depends on being false here.
  expect(
    await db.orders.updateMany({
      where: { id: "o1", AND: [{ OR: [{ lastEventAt: null }, { lastEventAt: { isSet: false } }] }] },
    }),
  ).toEqual({ count: 0 });
  // And the pin the row does satisfy matches.
  expect(await db.orders.updateMany({ where: { id: "o1", lastEventAt: at } })).toEqual({ count: 1 });
});

// ---------------------------------------------------------------------------
// Lane note 1, the creation writer: the select it needs and the pin it takes.
//
// `recordOrderEventOnly` reads the row before it writes. Its select was two fields, so
// `lastEventAt` came back undefined on every row and the heal's pin always took the "absent"
// branch - a heal on a row that does carry a timestamp would have pinned a shape the row does
// not have, matched nothing, and dropped the write. The word in that select is the whole fix,
// and without the two cases below reverting it keeps every test green.
// ---------------------------------------------------------------------------

const creationWriter = (log: { seq: number }[], version: number | null, lastEventAt: Date | null | undefined) => {
  const created: any[] = [];
  const updates: any[] = [];
  const db: any = asTransactionHandle({
    orders: {
      // The select is honoured, because it is the thing being measured: a double that returned
      // every field whatever was asked for kept this case green with the select reverted, which
      // is exactly the shape a reader would delete the word on.
      findUnique: async (args: any) => {
        const row: Record<string, any> = { stateVersion: version, stateProjection: null, lastEventAt };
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
    $runCommandRaw: rawCommandDouble(),
    order_events: {
      findMany: async () => log,
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  });
  return { db, created, updates };
};

const place = (db: any) =>
  recordOrderEventOnly(db, {
    orderId: "o1",
    kind: "order_placed",
    actorType: "buyer",
    discriminator: "placed-1",
  } as any);

it("the creation writer's heal pins the timestamp the row actually carries (lane note 1)", async () => {
  // The select's word, measured: with `lastEventAt` read, the pin is the exact value. Revert the
  // select to two fields and this case reds, because the pin becomes the absent clause instead.
  const at = new Date("2026-12-10T09:00:00Z");
  const { db, created, updates } = creationWriter([{ seq: 3 }], 1, at);

  const out = await place(db);

  expect(updates[0].where).toEqual({ id: "o1", lastEventAt: at });
  expect(out).toEqual({ count: 1, seq: 5 });
  expect(created.map((row) => ({ seq: row.seq, kind: row.kind }))).toEqual([
    { seq: 4, kind: SEQ_HEALED_KIND },
    { seq: 5, kind: "order_placed" },
  ]);
});

it("the creation writer's heal pins absent when the row has no timestamp, and still lands (lane note 1)", async () => {
  const { db, created, updates } = creationWriter([{ seq: 3 }], 1, undefined);

  const out = await place(db);

  expect(updates[0].where).toEqual({
    id: "o1",
    AND: [{ OR: [{ lastEventAt: null }, { lastEventAt: { isSet: false } }] }],
  });
  expect(out).toEqual({ count: 1, seq: 5 });
  expect(created).toHaveLength(2);
});

// The stamp dates the newest fact on the log, so an append that carries an older `at` must not move
// it backwards. The shape is not hypothetical: a repair or a backfill writes a 2025 dispute onto a
// 2026 order, and the column it lands on is the one the heal pin reads and the next writer trusts.
it("never moves lastEventAt backwards when the appended fact is older than the row's stamp", async () => {
  const later = new Date("2026-12-19T10:00:00.000Z");
  const earlier = new Date("2025-11-02T10:00:00.000Z");
  const { db, created, updates } = writer([{ seq: 1 }], 1, later);

  const out = await recordOrderEvent(
    db,
    {
      orderId: "o1",
      kind: "chargeback_opened",
      actorType: "provider",
      discriminator: "dispute:dp-1",
      at: earlier,
    } as any,
    { where: { id: "o1" }, data: {} },
  );

  expect(out).toEqual({ count: 1, seq: 2 });
  // The column keeps the later time it already held...
  expect(updates[0].data.lastEventAt).toEqual(later);
  // ...and the log keeps the fact at its true time, so the event is not restated as a newer one.
  expect(created.map((row) => row.at)).toEqual([earlier]);
});

it("still moves lastEventAt forward for an ordinary append", async () => {
  const earlier = new Date("2026-12-19T09:00:00.000Z");
  const later = new Date("2026-12-19T10:00:00.000Z");
  const { db, updates } = writer([{ seq: 1 }], 1, earlier);

  await recordOrderEvent(
    db,
    { orderId: "o1", kind: "packed", actorType: "seller", discriminator: "pack-2", at: later } as any,
    { where: { id: "o1" }, data: {} },
  );

  expect(updates[0].data.lastEventAt).toEqual(later);
});

// The other writer, and the reason this case exists: `recordOrderEventOnly` sets the same column,
// and until this case drove it nothing held that half - reverting its site left every suite green.
// The helper is shared, so this case has to red when the SECOND caller is reverted and stay green
// when only the first is; otherwise it is testing the helper rather than the caller.
it("the creation writer never moves lastEventAt backwards either", async () => {
  const later = new Date("2026-12-19T10:00:00.000Z");
  const earlier = new Date("2025-11-02T10:00:00.000Z");
  const { db, created, updates } = creationWriter([{ seq: 3 }], 1, later);

  const out = await recordOrderEventOnly(db, {
    orderId: "o1",
    kind: "order_placed",
    actorType: "buyer",
    discriminator: "placed-1",
    at: earlier,
  } as any);

  expect(out.count).toBe(1);
  // The column keeps the later time it already held, and the log keeps the facts at their true
  // time - both rows this writer appends (the heal row and the event) carry the event's own `at`.
  expect(updates[0].data.lastEventAt).toEqual(later);
  expect(created.map((row) => row.at)).toEqual([earlier, earlier]);
});

it("the creation writer still moves lastEventAt forward for an ordinary append", async () => {
  const earlier = new Date("2026-12-19T09:00:00.000Z");
  const later = new Date("2026-12-19T10:00:00.000Z");
  const { db, updates } = creationWriter([{ seq: 3 }], 1, earlier);

  await recordOrderEventOnly(db, {
    orderId: "o1",
    kind: "order_placed",
    actorType: "buyer",
    discriminator: "placed-1",
    at: later,
  } as any);

  expect(updates[0].data.lastEventAt).toEqual(later);
});
