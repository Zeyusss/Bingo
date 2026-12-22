// The shared raw-command double answers the version move from a store of its own. These cases pin
// what it reports, because `advanceVersion` treats that number as the version the row holds: a
// canned answer told every suite the row was holding a number it never reached, and it could not
// express a row that is already ahead of the caller at all.
import { rawCommandDouble, versionlessRawCommandDouble } from "../helpers/raw-command";

const versionMove = (orderId: string) => ({
  findAndModify: "orders",
  query: { _id: { $oid: orderId } },
  update: [{ $set: { stateVersion: { $add: [{ $ifNull: ["$stateVersion", 0] }, 1] } } }],
  new: true,
});

it("answers 1 for an order it has not seen, which is what every suite saw before", async () => {
  const raw = rawCommandDouble();
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 1 }, ok: 1 });
});

it("moves the number on the next write instead of answering 1 again", async () => {
  const raw = rawCommandDouble();
  await raw(versionMove("o1"));
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 2 }, ok: 1 });
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 3 }, ok: 1 });
  expect(raw.versions.get("o1")).toBe(3);
});

it("starts an order where the seed put it, so a row can be ahead of the caller", async () => {
  const raw = rawCommandDouble({ o1: 7 });
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 8 }, ok: 1 });
});

it("keeps one order's number off another's", async () => {
  const raw = rawCommandDouble({ o1: 4 });
  await raw(versionMove("o1"));
  await expect(raw(versionMove("o2"))).resolves.toEqual({ value: { stateVersion: 1 }, ok: 1 });
  expect(raw.versions.get("o1")).toBe(5);
  expect(raw.versions.get("o2")).toBe(1);
});

it("still answers the stock update and the cursor read the way it did", async () => {
  const raw = rawCommandDouble();
  await expect(raw({ updates: "products" })).resolves.toEqual({ n: 1, nModified: 1, ok: 1 });
  await expect(raw({ find: "orders" })).resolves.toEqual({ cursor: { firstBatch: [] }, ok: 1 });
});

// The distinction the header now states, pinned so a later edit cannot merge the two doubles back
// into one: a suite whose read models no version appends twice without the writer's refusal, and a
// suite on the deriving double sees the number climb.
it("answers 1 on every write for a versionless read, so a second append is not refused", async () => {
  const raw = versionlessRawCommandDouble();
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 1 }, ok: 1 });
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 1 }, ok: 1 });
});

it("climbs on the second write for a suite that asks whether the version moved", async () => {
  const raw = rawCommandDouble();
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 1 }, ok: 1 });
  await expect(raw(versionMove("o1"))).resolves.toEqual({ value: { stateVersion: 2 }, ok: 1 });
});
