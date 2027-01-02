// The shop's own delivery table: the switch, the zones, and the wall between shops.
//
// Every route here is scoped by the seller's own shop inside the controller, because the path
// carries no shop id - so the case that matters most is the one where a seller names a zone key that
// belongs to somebody else: it has to answer 404 and write nothing.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn(), update: jest.fn() },
    shipping_zones: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    shipping_zone_methods: {
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

import prisma from "@packages/libs/prisma";
import {
  createShopShippingZone,
  deleteShopShippingZone,
  getShopShipping,
  moveShopShippingZone,
  updateShopShippingMode,
  updateShopShippingZone,
  updateShopShippingZoneRate,
} from "../../apps/seller-service/src/controllers/seller/shipping";

const db = prisma as any;
// A real shop id is a 24-hex ObjectId, and the zone key is namespaced by it.
const SHOP_ID = "0123456789abcdef01234567";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (handler: any, req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await handler({ seller: { id: "seller-1" }, ...req }, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  // Reset rather than clear: `clearAllMocks` leaves a queued `...Once` answer behind, and this file
  // queues one in the failed-transaction case - a leftover there would answer the next case's first
  // call. Everything the mocks need is set below, on every case, so resetting costs nothing.
  jest.resetAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: SHOP_ID, name: "My shop", shippingMode: "platform" });
  db.shops.update.mockResolvedValue({});
  db.shipping_zones.findMany.mockResolvedValue([]);
  db.shipping_zones.findFirst.mockResolvedValue(null);
  db.shipping_zones.create.mockResolvedValue({ id: "zone-1" });
  db.shipping_zones.update.mockResolvedValue({});
  db.shipping_zones.delete.mockResolvedValue({});
  db.shipping_zone_methods.findMany.mockResolvedValue([]);
  db.shipping_zone_methods.create.mockResolvedValue({ id: "method-1" });
  db.shipping_zone_methods.update.mockResolvedValue({ id: "method-1", rateValue: 4500 });
  db.shipping_zone_methods.deleteMany.mockResolvedValue({ count: 1 });
  // The callback form: the body runs against the transaction client, and a case that wants the
  // failing side overrides this with a rejection. The array form is accepted too, so the mock does not
  // care which one the controller reaches for - only what the transaction contains.
  db.$transaction.mockImplementation((body: any) =>
    typeof body === "function" ? body(db) : Promise.all(body),
  );
});

describe("reading the shop's delivery", () => {
  it("answers the mode, the zones and the carrier's governorates", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: `shop-${SHOP_ID}-cairo`, name: "Cairo", governorateIds: [1], position: 0, isFallback: false, defaultParcelsDays: null },
    ]);
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: `shop-${SHOP_ID}-cairo`, name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res, body } = await call(getShopShipping, {});

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.mode).toBe("platform");
    expect(body.zones[0].priced).toBe(true);
    expect(body.zones[0].rate.rateValue).toBe(4500);
    expect(body.governorates.length).toBeGreaterThan(20);
    // The read is scoped to this shop's rows, never the platform's.
    expect(db.shipping_zones.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerShopId: SHOP_ID } }),
    );
  });
});

describe("the switch", () => {
  it("answers Bingo's own table beside the shop's, so a seller can read what they are charged", async () => {
    db.shipping_zones.findMany.mockImplementation(async (args: any) =>
      (args?.where ?? {}).ownerShopId === null
        ? [
            {
              key: "greater-cairo",
              name: "Greater Cairo",
              governorateIds: [1],
              locations: [{ kind: "governorate", code: "1" }],
              position: 0,
              isFallback: false,
              defaultParcelsDays: null,
            },
          ]
        : [],
    );
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { zoneKey: "greater-cairo", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res, body } = await call(getShopShipping, {});

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.platformZones).toHaveLength(1);
    expect(body.platformZones[0]).toMatchObject({
      key: "greater-cairo",
      name: "Greater Cairo",
      priced: true,
      rate: { rateValue: 4500 },
    });
    expect(body.platformZones[0].locations).toEqual([{ kind: "governorate", code: "1" }]);
  });

  it("writes the mode the seller chose", async () => {
    // The switch stays open on purpose: a feature that is switched off is a feature nobody can test,
    // and this one is exercised against Stripe in test. What tells the seller first is the screen's
    // own sentence, not a refusal here.
    const { res, body } = await call(updateShopShippingMode, { body: { mode: "own" } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.mode).toBe("own");
    expect(db.shops.update).toHaveBeenCalledWith({ where: { id: SHOP_ID }, data: { shippingMode: "own" } });
  });

  it("refuses a mode that is neither of the two", async () => {
    const { next } = await call(updateShopShippingMode, { body: { mode: "everywhere" } });

    expect(db.shops.update).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]).toBeTruthy();
  });
});

describe("the shop's zones", () => {
  it("creates a zone above the shop's fallback, namespaced by the shop, and renumbers", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: `shop-${SHOP_ID}-cairo`, position: 0, isFallback: false },
      { key: `shop-${SHOP_ID}-rest`, position: 1, isFallback: true },
    ]);

    const { res, body } = await call(createShopShippingZone, {
      body: { name: "Delta", governorateIds: [2] },
    });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(body.key).toBe(`shop-${SHOP_ID}-delta`);
    expect(db.shipping_zones.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ key: `shop-${SHOP_ID}-delta`, ownerShopId: SHOP_ID, position: 1 }),
    });
    expect(db.shipping_zones.update.mock.calls.map((entry: any[]) => [entry[0].where.key, entry[0].data.position])).toEqual([
      [`shop-${SHOP_ID}-cairo`, 0],
      [`shop-${SHOP_ID}-delta`, 1],
      [`shop-${SHOP_ID}-rest`, 2],
    ]);
  });

  it("writes a shop's coverage as places, and leaves the carrier's ids empty", async () => {
    db.shipping_zones.findMany.mockResolvedValue([]);

    const { res } = await call(createShopShippingZone, {
      body: { name: "Delta", governorateIds: [2, 3] },
    });

    expect(res.status).toHaveBeenCalledWith(201);
    const created = db.shipping_zones.create.mock.calls[0][0].data;
    // Places, not ids: a shop's rows price from `locations`, and `governorateIds` is the platform's
    // migration source. A shop row carrying both would be two answers waiting to disagree.
    expect(created.locations).toEqual([
      { kind: "governorate", code: "2" },
      { kind: "governorate", code: "3" },
    ]);
    expect(created.governorateIds).toEqual([]);
  });

  it("rewrites a shop's coverage as places when the ticked governorates change", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({
      key: `shop-${SHOP_ID}-cairo`,
      ownerShopId: SHOP_ID,
      governorateIds: [1],
      locations: [{ kind: "governorate", code: "1" }],
    });

    const { res } = await call(updateShopShippingZone, {
      params: { key: `shop-${SHOP_ID}-cairo` },
      body: { governorateIds: [1, 2] },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.shipping_zones.update).toHaveBeenCalledWith({
      where: { key: `shop-${SHOP_ID}-cairo` },
      data: {
        governorateIds: [],
        locations: [
          { kind: "governorate", code: "1" },
          { kind: "governorate", code: "2" },
        ],
      },
    });
  });

  it("refuses a zone that covers nothing, because it would never price an order", async () => {
    const { next } = await call(createShopShippingZone, {
      body: { name: "Nowhere", governorateIds: [] },
    });

    expect(db.shipping_zones.create).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.create).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]?.message).toMatch(/would never price anything/);
  });

  it("lets the fallback cover nothing, because that is what it is for", async () => {
    const { res, body } = await call(createShopShippingZone, {
      body: { name: "Rest of Egypt", governorateIds: [], isFallback: true },
    });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(body.isFallback).toBe(true);
  });

  it("refuses an edit that would leave a zone covering nothing", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({
      key: `shop-${SHOP_ID}-cairo`,
      ownerShopId: SHOP_ID,
      governorateIds: [1],
      locations: [{ kind: "governorate", code: "1" }],
      isFallback: false,
    });

    const { next } = await call(updateShopShippingZone, {
      params: { key: `shop-${SHOP_ID}-cairo` },
      body: { governorateIds: [] },
    });

    expect(db.shipping_zones.update).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]?.message).toMatch(/would never price anything/);
  });

  it("refuses to take the fallback flag off a zone that covers nothing", async () => {
    // The other way into the same state: the row is the fallback and covers nothing by design, and
    // clearing the flag would leave a zone that prices nothing while claiming to be an ordinary one.
    db.shipping_zones.findFirst.mockResolvedValue({
      key: `shop-${SHOP_ID}-rest`,
      ownerShopId: SHOP_ID,
      governorateIds: [],
      locations: [],
      isFallback: true,
    });

    const { next } = await call(updateShopShippingZone, {
      params: { key: `shop-${SHOP_ID}-rest` },
      body: { isFallback: false },
    });

    expect(db.shipping_zones.update).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]?.message).toMatch(/would never price anything/);
  });

  it("refuses a place kind the screen cannot express, and names what it can", async () => {
    // The wider vocabulary is on disk and is not a seller feature in this cut. Dropping the place
    // instead would save a zone that covers nothing and read as a zone the seller had emptied.
    const { next } = await call(createShopShippingZone, {
      body: { name: "Egypt by country", locations: [{ kind: "country", code: "EG" }] },
    });

    expect(db.shipping_zones.create).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]?.message).toMatch(/coverage by governorate/);
  });

  it("refuses a postcode on an edit too, rather than writing an empty list over the coverage", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({
      key: `shop-${SHOP_ID}-cairo`,
      ownerShopId: SHOP_ID,
      governorateIds: [1],
      locations: [{ kind: "governorate", code: "1" }],
      isFallback: false,
    });

    const { next } = await call(updateShopShippingZone, {
      params: { key: `shop-${SHOP_ID}-cairo` },
      body: { locations: [{ kind: "postcode", code: "44519" }] },
    });

    expect(db.shipping_zones.update).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]?.message).toMatch(/coverage by governorate/);
  });

  it("accepts a read-and-write-back of the places the response carries", async () => {
    // A client that reads a zone and writes it back sends `locations`. Governorate places are the
    // shape the screen can express, so they round-trip instead of being refused.
    const { res } = await call(createShopShippingZone, {
      body: { name: "Delta", locations: [{ kind: "governorate", code: "2" }] },
    });

    expect(res.status).toHaveBeenCalledWith(201);
    const created = db.shipping_zones.create.mock.calls[0][0].data;
    expect(created.locations).toEqual([{ kind: "governorate", code: "2" }]);
  });

  it("refuses a second fallback, because one address would have two answers", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: `shop-${SHOP_ID}-rest`, position: 0, isFallback: true },
    ]);

    const { next } = await call(createShopShippingZone, {
      body: { name: "Elsewhere", governorateIds: [], isFallback: true },
    });

    expect(db.shipping_zones.create).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]).toBeTruthy();
  });

  it("cannot touch a zone key that is not this shop's", async () => {
    // The path carries no shop id, so this is the wall: another shop's key reads as absent.
    db.shipping_zones.findFirst.mockResolvedValue(null);

    const { next } = await call(updateShopShippingZone, {
      params: { key: "shop-2-cairo" },
      body: { name: "Hijacked" },
    });

    // A not-found leaves through the error handler, not through a 200 with a silent no-op.
    expect(next.mock.calls[0][0]?.statusCode).toBe(404);
    expect(db.shipping_zones.update).not.toHaveBeenCalled();
    expect(db.shipping_zones.findFirst).toHaveBeenCalledWith({
      where: { key: "shop-2-cairo", ownerShopId: SHOP_ID },
    });
  });

  it("deletes the zone's rates with the zone, in one transaction", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ key: `shop-${SHOP_ID}-cairo`, ownerShopId: SHOP_ID });

    const { res, body } = await call(deleteShopShippingZone, { params: { key: `shop-${SHOP_ID}-cairo` } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.shipping_zone_methods.deleteMany).toHaveBeenCalledWith({ where: { zoneKey: `shop-${SHOP_ID}-cairo` } });
    expect(db.shipping_zones.delete).toHaveBeenCalledWith({ where: { key: `shop-${SHOP_ID}-cairo` } });
    // One call carrying both writes, not two awaited in turn: the window this closes is the one
    // between them, where the rates are gone and the zone is still there. The callback form is what
    // keeps the two writes readable as `tx.…` statements to the guards that police them.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(typeof db.$transaction.mock.calls[0][0]).toBe("function");
    // The rates' count is read and reported: a delete that never asks how many rows went cannot tell
    // "no rates on that zone" from "the write did nothing".
    expect(body.ratesRemoved).toBe(1);
  });

  it("leaves the zone in place when the transaction fails, so nothing is half-deleted", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ key: `shop-${SHOP_ID}-cairo`, ownerShopId: SHOP_ID });
    db.$transaction.mockRejectedValueOnce(new Error("the database went away mid-delete"));

    const { res, next } = await call(deleteShopShippingZone, { params: { key: `shop-${SHOP_ID}-cairo` } });

    // The failure leaves through the error handler, and the renumber that follows a successful delete
    // never runs - so a caller cannot read a half-applied delete as a success.
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next.mock.calls[0][0]).toBeTruthy();
    expect(db.shipping_zones.update).not.toHaveBeenCalled();
  });

  it("moves a zone one place and renumbers this shop's list only", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: `shop-${SHOP_ID}-cairo`, position: 0 },
      { key: `shop-${SHOP_ID}-delta`, position: 1 },
    ]);

    const { res, body } = await call(moveShopShippingZone, {
      params: { key: `shop-${SHOP_ID}-delta` },
      body: { direction: "up" },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.order).toEqual([`shop-${SHOP_ID}-delta`, `shop-${SHOP_ID}-cairo`]);
  });
});

describe("the shop's rate", () => {
  it("writes the figure onto the zone's first method", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ key: `shop-${SHOP_ID}-cairo`, ownerShopId: SHOP_ID });
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { id: "method-1", zoneKey: `shop-${SHOP_ID}-cairo`, name: "Standard delivery", position: 0, rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res, body } = await call(updateShopShippingZoneRate, {
      params: { key: `shop-${SHOP_ID}-cairo` },
      body: { rateType: "flat", rateValue: 4500 },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.shipping_zone_methods.update).toHaveBeenCalledWith({
      where: { id: "method-1" },
      data: { rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    });
    expect(body.unpriced).toBe(false);
  });

  it("refuses a percentage rate, in the words that explain why", async () => {
    // The seller is the person who meets this one, so the sentence has to teach them: a share of the
    // order charges more to ship a light, expensive thing than a heavy, cheap one, and the percentage
    // they were thinking of belongs on the cash-on-delivery fee. "Invalid rate type" would teach them
    // nothing and they would try it again.
    db.shipping_zones.findFirst.mockResolvedValue({ key: `shop-${SHOP_ID}-cairo`, ownerShopId: SHOP_ID });
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { id: "method-1", zoneKey: `shop-${SHOP_ID}-cairo`, name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { next } = await call(updateShopShippingZoneRate, {
      params: { key: `shop-${SHOP_ID}-cairo` },
      body: { rateType: "percent", rateValue: 500 },
    });

    const refusal = String((next.mock.calls[0] ?? [])[0]?.message ?? "");
    expect(refusal).toMatch(/light, expensive item cost more to ship than a heavy, cheap one/);
    expect(refusal).toMatch(/cash-on-delivery fee/);
    expect(db.shipping_zone_methods.update).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.create).not.toHaveBeenCalled();
  });

  it("refuses an edit to a rate that is already percent, so its owner learns the option is gone", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ key: `shop-${SHOP_ID}-cairo`, ownerShopId: SHOP_ID });
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { id: "method-1", zoneKey: `shop-${SHOP_ID}-cairo`, name: "Standard delivery", position: 0, rateType: "percent", rateValue: 500, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { next } = await call(updateShopShippingZoneRate, {
      params: { key: `shop-${SHOP_ID}-cairo` },
      body: { rateValue: 600 },
    });

    expect(String((next.mock.calls[0] ?? [])[0]?.message ?? "")).toMatch(/cash-on-delivery fee/);
    expect(db.shipping_zone_methods.update).not.toHaveBeenCalled();
  });

  it("refuses to price another shop's zone", async () => {
    db.shipping_zones.findFirst.mockResolvedValue(null);

    const { next } = await call(updateShopShippingZoneRate, {
      params: { key: "shop-2-cairo" },
      body: { rateValue: 100 },
    });

    expect(next.mock.calls[0][0]?.statusCode).toBe(404);
    expect(db.shipping_zone_methods.update).not.toHaveBeenCalled();
  });
});
