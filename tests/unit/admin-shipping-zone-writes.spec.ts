// The doors that change the zone list, and the two that change what a buyer is charged.
//
// The zone table is the rule: the first zone covering an address prices it, so adding, moving and
// deleting a zone changes what a checkout costs as surely as a rate does. Each of these cases drives
// the route function itself against a mocked collection, so a handler that answers 200 without
// writing, or writes without the order it promised, fails here rather than on a running stack.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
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
    shipping_pair_overrides: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
  },
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  __esModule: true,
  auditAdminAction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import {
  createShippingZone,
  deleteShippingZone,
  moveShippingZone,
  updateShippingZone,
  updateShippingZoneRate,
} from "../../apps/admin-service/src/controllers/admin/shipping-zones";
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (handler: any, req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await handler(req, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

const cairo = SHIPPING_GOVERNORATES.find((g) => g.en === "Cairo")!;

beforeEach(() => {
  jest.clearAllMocks();
  db.shipping_zones.findFirst.mockResolvedValue(null);
  db.shipping_zones.findMany.mockResolvedValue([]);
  db.shipping_zones.create.mockResolvedValue({ id: "zone-1" });
  db.shipping_zones.update.mockResolvedValue({});
  db.shipping_zones.delete.mockResolvedValue({});
  db.shipping_zone_methods.findMany.mockResolvedValue([]);
  db.shipping_zone_methods.create.mockResolvedValue({ id: "method-1" });
  db.shipping_zone_methods.update.mockResolvedValue({ id: "method-1", rateValue: 4500 });
  db.shipping_zone_methods.deleteMany.mockResolvedValue({ count: 1 });
});

describe("setting a zone's rate", () => {
  it("writes the figure onto the zone's existing first method", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ id: "zone-1", key: "delta", name: "Delta", governorateIds: [], isFallback: false });
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { id: "method-1", zoneKey: "delta", name: "Standard delivery", position: 0, rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res, body } = await call(updateShippingZoneRate, {
      params: { key: "delta" },
      body: { rateType: "flat", rateValue: "4500", perItemMinor: "", freeAboveMinor: "" },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.shipping_zone_methods.update).toHaveBeenCalledWith({
      where: { id: "method-1" },
      data: { rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    });
    expect(body.rateValue).toBe(4500);
    expect(body.unpriced).toBe(false);
  });

  it("creates the method when the zone has none, rather than answering 200 with nothing written", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ id: "zone-1", key: "delta", name: "Delta", governorateIds: [], isFallback: false });
    db.shipping_zone_methods.findMany.mockResolvedValue([]);

    await call(updateShippingZoneRate, {
      params: { key: "delta" },
      body: { rateType: "flat", rateValue: 4500 },
      user: { id: "admin-1" },
    });

    expect(db.shipping_zone_methods.create).toHaveBeenCalledWith({
      data: { zoneKey: "delta", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    });
  });

  it("refuses a percentage rate, and says why rather than calling it invalid", async () => {
    // The percentage arm is closed: a share of the order makes a light, expensive item cost more to
    // ship than a heavy, cheap one, which is not what a courier charges. The sentence has to teach the
    // person reading it - the admin here, the seller on the same refusal in the seller service - so
    // this asserts the reason and where the percentage would belong, not only the status.
    db.shipping_zones.findFirst.mockResolvedValue({ id: "zone-1", key: "delta", name: "Delta", governorateIds: [], isFallback: false });
    db.shipping_zone_methods.findMany.mockResolvedValue([]);
    const { res, body } = await call(updateShippingZoneRate, {
      params: { key: "delta" },
      body: { rateType: "percent", rateValue: 500 },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.shipping_zone_methods.update).not.toHaveBeenCalled();
    expect(db.shipping_zone_methods.create).not.toHaveBeenCalled();
    expect(String(body.message)).toMatch(/light, expensive item cost more to ship than a heavy, cheap one/);
    expect(String(body.message)).toMatch(/cash-on-delivery fee/);
  });

  it("keeps pricing a row that is already percent, and refuses it at the next edit", async () => {
    // The grandfather, in one case: the row the shop already has keeps its rate (the pricing function
    // is untouched, which shipping-price.spec.ts pins), and the first write that touches it is
    // refused - that refusal is how its owner learns the option is gone.
    db.shipping_zones.findFirst.mockResolvedValue({ id: "zone-1", key: "delta", name: "Delta", governorateIds: [], isFallback: false });
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { id: "method-1", zoneKey: "delta", name: "Standard delivery", position: 0, rateType: "percent", rateValue: 500, perItemMinor: null, freeAboveMinor: null },
    ]);

    const { res, body } = await call(updateShippingZoneRate, {
      params: { key: "delta" },
      body: { rateValue: 600 },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(String(body.message)).toMatch(/cash-on-delivery fee/);
    expect(db.shipping_zone_methods.update).not.toHaveBeenCalled();
  });

  it("accepts a blank figure as a withdrawal of the rate, which is not the same as free", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ id: "zone-1", key: "delta", name: "Delta", governorateIds: [], isFallback: false });
    db.shipping_zone_methods.findMany.mockResolvedValue([
      { id: "method-1", zoneKey: "delta", name: "Standard delivery", position: 0, rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
    ]);
    db.shipping_zone_methods.update.mockResolvedValue({ id: "method-1", rateType: "flat", rateValue: null });

    const { body } = await call(updateShippingZoneRate, {
      params: { key: "delta" },
      body: { rateValue: "" },
      user: { id: "admin-1" },
    });

    expect(db.shipping_zone_methods.update).toHaveBeenCalledWith({
      where: { id: "method-1" },
      data: { rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null },
    });
    expect(body.unpriced).toBe(true);
  });

  it("answers 404 for a key that is not the platform's, rather than editing another table's row", async () => {
    db.shipping_zones.findFirst.mockResolvedValue(null);

    const { res } = await call(updateShippingZoneRate, {
      params: { key: "shop-a-cairo" },
      body: { rateValue: 1000 },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(404);
    expect(db.shipping_zone_methods.update).not.toHaveBeenCalled();
  });
});

describe("creating a zone", () => {
  it("puts the new zone above the fallback and renumbers the list", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", position: 0, isFallback: false },
      { key: "rest-of-egypt", name: "Rest of Egypt", position: 1, isFallback: true },
    ]);

    const { res, body } = await call(createShippingZone, {
      body: { name: "Cairo centre", governorateIds: [cairo.id] },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(body.key).toBe("cairo-centre");
    expect(db.shipping_zones.update.mock.calls.map((entry: any[]) => [entry[0].where.key, entry[0].data.position])).toEqual([
      ["greater-cairo", 0],
      ["cairo-centre", 1],
      ["rest-of-egypt", 2],
    ]);
    // Coverage is written as both columns from the one list, so a zone created here is a migrated row and
    // the audit's "not yet migrated" count measures history rather than the rows this door writes.
    expect(db.shipping_zones.create).toHaveBeenCalledWith({
      data: {
        key: "cairo-centre",
        name: "Cairo centre",
        governorateIds: [cairo.id],
        locations: [{ kind: "governorate", code: String(cairo.id) }],
        position: 1,
        isFallback: false,
        defaultParcelsDays: null,
        ownerShopId: null,
      },
    });
    // A zone with no method is a zone with no rate, so the method exists from birth and waits for one.
    expect(db.shipping_zone_methods.create).toHaveBeenCalledWith({
      data: { zoneKey: "cairo-centre", name: "Standard delivery", position: 0, rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null },
    });
  });

  it("refuses a second fallback, because an address no zone covers would have two answers", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "rest-of-egypt", name: "Rest of Egypt", position: 0, isFallback: true },
    ]);

    const { res } = await call(createShippingZone, {
      body: { name: "Elsewhere", governorateIds: [], isFallback: true },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.shipping_zones.create).not.toHaveBeenCalled();
  });

  it("refuses a governorate id the carrier's table does not have", async () => {
    const { res } = await call(createShippingZone, {
      body: { name: "Nowhere", governorateIds: [9999] },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.shipping_zones.create).not.toHaveBeenCalled();
  });
});

describe("editing and deleting a zone", () => {
  it("replaces a zone's coverage rather than merging it, so a governorate can be removed", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({
      id: "zone-1",
      key: "delta",
      name: "Delta",
      governorateIds: [cairo.id, SHIPPING_GOVERNORATES[1].id],
      isFallback: false,
    });

    const { res } = await call(updateShippingZone, {
      params: { key: "delta" },
      body: { governorateIds: [cairo.id] },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.shipping_zones.update).toHaveBeenCalledWith({
      where: { key: "delta" },
      // Both columns, because coverage is one answer: an edit that moved only the ids would leave the
      // row's places on the previous list, and the read prefers the places.
      data: { governorateIds: [cairo.id], locations: [{ kind: "governorate", code: String(cairo.id) }] },
    });
  });

  it("deletes a zone's methods with it, so no rate outlives the zone it priced", async () => {
    db.shipping_zones.findFirst.mockResolvedValue({ id: "zone-1", key: "delta", name: "Delta", governorateIds: [cairo.id], isFallback: false });
    db.shipping_zones.findMany.mockResolvedValue([]);

    const { res } = await call(deleteShippingZone, {
      params: { key: "delta" },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.shipping_zone_methods.deleteMany).toHaveBeenCalledWith({ where: { zoneKey: "delta" } });
    expect(db.shipping_zones.delete).toHaveBeenCalledWith({ where: { key: "delta" } });
  });

  it("moves a zone one place and renumbers the whole list from the order it produced", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", position: 0, isFallback: false },
      { key: "delta", name: "Delta", position: 1, isFallback: false },
    ]);

    const { res, body } = await call(moveShippingZone, {
      params: { key: "delta" },
      body: { direction: "up" },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.order).toEqual(["delta", "greater-cairo"]);
    expect(db.shipping_zones.update.mock.calls.map((entry: any[]) => [entry[0].where.key, entry[0].data.position])).toEqual([
      ["delta", 0],
      ["greater-cairo", 1],
    ]);
  });

  it("refuses to move the first zone up, rather than renumbering nothing", async () => {
    db.shipping_zones.findMany.mockResolvedValue([
      { key: "greater-cairo", name: "Greater Cairo", position: 0, isFallback: false },
    ]);

    const { res } = await call(moveShippingZone, {
      params: { key: "greater-cairo" },
      body: { direction: "up" },
      user: { id: "admin-1" },
    });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.shipping_zones.update).not.toHaveBeenCalled();
  });
});
