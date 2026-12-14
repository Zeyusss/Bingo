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
import { recordOrderEvent, SEQ_HEALED_KIND } from "../../apps/order-service/src/utils/order-events";
import { summariseReplayFindings } from "../../apps/order-service/src/utils/order-events-replay";

const writer = (log: { seq: number }[], version: number | null, lastEventAt: Date | null = null) => {
  const created: any[] = [];
  const updates: any[] = [];
  const db: any = {
    orders: {
      findUnique: async () => ({ stateVersion: version, stateProjection: null, lastEventAt }),
      updateMany: async (args: any) => {
        updates.push(args);
        return { count: 1 };
      },
    },
    order_events: {
      // The writer asks for the log newest-first; the double answers in that order.
      findMany: async () => log,
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  };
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
  // The claim carries the caller's terms plus the write's own timestamp, which is nullable and
  // therefore expressible: a pin on `stateVersion` would be sent as `0` against a row holding
  // null, match nothing, and drop the write silently.
  expect(updates[0].where).toEqual({ id: "o1", deliveryStatus: "Ordered", lastEventAt: null });
});

it("keeps the ordinary append exactly as it was: the increment's own number, no heal row", async () => {
  const { db, created, updates } = writer([{ seq: 1 }], 1);

  const out = await append(db);

  expect(updates[0].data.stateVersion).toEqual({ increment: 1 });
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
  const replay = (heals: number) => ({ orders: 0, compared: 0, findings: [], heals });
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

  // The write lands, pinned on the timestamp the row carries - null, which a nullable field can
  // express - rather than on the version, which the client would send as `0` and which matches
  // no document holding null.
  expect(updates[0].where).toEqual({ id: "o1", deliveryStatus: "Ordered", lastEventAt: null });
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
  const matches = (where: Record<string, any>) =>
    Object.entries(where).every(([key, want]) =>
      want === null ? row[key] === null || row[key] === undefined : row[key] === want,
    );
  const db: any = {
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
    order_events: {
      findMany: async () => [{ seq: 1 }],
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  };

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
  // The pin is the timestamp, not the version: `0` would match no document holding null.
  expect(updates[0].where).toEqual({ id: "o1", deliveryStatus: "Ordered", lastEventAt: null });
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
  const db: any = {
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
    order_events: {
      findMany: async () => [{ seq: 1 }],
      findUnique: async () => null,
      create: async (args: any) => {
        created.push(args.data);
        return args.data;
      },
    },
  };

  const out = await append(db);

  expect(out).toEqual({ count: 0, seq: null });
  expect(updated).toBe(0);
  expect(created).toHaveLength(0);
  expect(row.lastEventAt).toBe(movedTo);
});
