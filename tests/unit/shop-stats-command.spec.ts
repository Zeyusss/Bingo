// Row 428. The shop-stat write is one `update` command sent through
// `$runCommandRaw`, and the rules it has to obey are MongoDB's rules about that
// document - not rules this codebase can see from a fake. The real server refused
// the command this branch shipped with: naming `totalVisitors` in `$inc` and
// `$setOnInsert` at once is code 40, "Updating the path 'totalVisitors' would
// create a conflict at 'totalVisitors'", answered with `ok: 1` and a
// `writeErrors` array - a refusal that reads as a cap miss to anyone looking at
// `n`.
//
// So these cases assert the command document itself, and the arms that answer a
// server which refused it. The cap conditions and the burst are measured against
// a real MongoDB in tests/integration/shop-analytics-burst.spec.ts.
const rows: any[] = [];
const SHOP = "aaaaaaaaaaaaaaaaaaaaaaaa";
let answers: any[] = [];
const commands: any[] = [];

jest.mock("@packages/libs/prisma", () => {
  const { applyShopStats } = require("./shop-stats-fake");
  return {
    __esModule: true,
    default: {
      uniqueShopVisitors: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async () => ({})),
        upsert: jest.fn(async () => ({})),
      },
      shops: { findUnique: jest.fn(async () => ({ id: "aaaaaaaaaaaaaaaaaaaaaaaa" })) },
      shopAnalytics: {
        findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.shopId === where.shopId) ?? null),
        create: jest.fn(async ({ data }: any) => {
          rows.push({ ...data, updatedAt: new Date(1) });
        }),
      },
      $runCommandRaw: jest.fn(async (command: any) => {
        commands.push(command);
        // A scripted answer wins, so the refusal arms can be driven; otherwise the
        // fake applies the command to its row.
        const scripted = answers.shift();
        if (typeof scripted === "function") return scripted(command);
        if (scripted) return scripted;
        return applyShopStats(rows, command);
      }),
    },
  };
});

import { applyShopStats } from "./shop-stats-fake";
import {
  updateShopAnalytics,
  MAX_INCREMENT_ATTEMPTS,
} from "../../apps/kafka-service/src/services/analytics.service";

const visit = (fields: Record<string, any> = {}) => ({
  action: "shop_visit",
  shopId: SHOP,
  country: "Egypt",
  city: "Cairo",
  device: "Phone",
  ...fields,
});

beforeEach(() => {
  rows.length = 0;
  commands.length = 0;
  answers = [];
});

it("creates a missing row with an insert whose document names totalVisitors once", async () => {
  // isNewVisitor is true for this event, which is exactly when the shipped command
  // put `totalVisitors` in both `$inc` and `$setOnInsert` and the server refused it.
  await updateShopAnalytics(visit({ userId: "u1" }));

  expect(commands).toHaveLength(1);
  expect(commands[0].insert).toBe("shopAnalytics");
  const document = commands[0].documents[0];
  expect(document.totalVisitors).toBe(1);
  expect(rows[0].totalVisitors).toBe(1);
  // The maps this one event touches, at one each.
  expect(document.countryStats).toEqual({ Egypt: 1 });
  expect(document.cityStats).toEqual({ Cairo: 1 });
  expect(document.deviceStats).toEqual({ Phone: 1 });
  expect(document.geoStats).toEqual({ Egypt: { Cairo: 1 } });
});

it("seeds totalVisitors at zero for a visit that is not a new visitor", async () => {
  await updateShopAnalytics(visit());

  const document = commands[0].documents[0];
  expect(document.totalVisitors).toBe(0);
  expect(rows[0].totalVisitors).toBe(0);
});

it("counts at most MAX_INCREMENT_ATTEMPTS commands, then says the write did not match or was refused", async () => {
  answers = Array.from({ length: MAX_INCREMENT_ATTEMPTS }, () => ({ n: 0, nModified: 0 }));

  await expect(updateShopAnalytics(visit())).rejects.toThrow(
    /did not match or was refused/,
  );
  expect(commands).toHaveLength(MAX_INCREMENT_ATTEMPTS);
});

it("does not count a write the server answered with n:1 and a writeErrors entry", async () => {
  // The shape the real server returns for a refused command: ok, n and a
  // writeErrors array. Reading n alone counted an event that was refused.
  answers = [
    { n: 1, writeErrors: [{ code: 40, errmsg: "conflict" }] },
    (command: any) => applyShopStats(rows, command),
  ];

  await updateShopAnalytics(visit());

  expect(commands).toHaveLength(2);
  expect(rows).toHaveLength(1);
});

it("counts a new visitor on an existing row, which is the shape the server refused", async () => {
  // The conflict needs both halves at once: a row that already exists, so the write
  // is an update, and a visitor row that is new, so `totalVisitors` is incremented.
  // The other cases in this file have one half each - an existing row with no userId,
  // a userId with no row - and neither can build the command the server refused, so
  // putting `$setOnInsert: { totalVisitors: 0 }` back left all of them green.
  rows.push({ shopId: SHOP, totalVisitors: 0, countryStats: {}, cityStats: {}, geoStats: {}, deviceStats: {}, updatedAt: new Date(1) });

  await updateShopAnalytics(visit({ userId: "u1" }));

  const command = commands[0].updates[0];
  expect(command.upsert).toBe(false);
  expect(command.u.$inc.totalVisitors).toBe(1);
  expect(rows[0].totalVisitors).toBe(1);
});

it("keeps the cap conditions on the update for a row that exists, and never asks an upsert to apply them", async () => {
  // A full country map, so the new country has no room and the write carries a cap
  // condition. The fake refuses `$expr` in an upsert's predicate the way MongoDB
  // does (code 224), so this case fails if the writer goes back to upserting with
  // conditions - which refused every first write for a shop in the burst spec.
  const full: Record<string, number> = {};
  for (let i = 0; i < 300; i++) full[String.fromCharCode(65 + (i % 26)) + String(Math.floor(i / 26))] = 1;
  rows.push({ shopId: SHOP, totalVisitors: 0, countryStats: full, cityStats: {}, geoStats: {}, deviceStats: {}, updatedAt: new Date(1) });

  await updateShopAnalytics(visit({ country: "Zzz Land" }));

  expect(commands[0].updates[0].upsert).toBe(false);
  expect(JSON.stringify(commands[0].updates[0].q)).toContain("$expr");
  // The map had no room, so the visit is filed under the spill key, which carries
  // no condition because it is the escape hatch.
  expect(rows[0].countryStats.Other).toBe(1);
});

it("retries a duplicate-key writeError and lands the event", async () => {
  // Another writer created the row between the read and the insert. The insert
  // loses the race with E11000, the retry re-reads the real row and updates it, so
  // the event lands exactly once.
  answers = [
    () => {
      rows.push({ shopId: SHOP, totalVisitors: 0, countryStats: { Egypt: 1 }, cityStats: {}, geoStats: {}, deviceStats: {}, updatedAt: new Date(1) });
      return { n: 0, writeErrors: [{ code: 11000, errmsg: "E11000 duplicate key" }] };
    },
    (command: any) => applyShopStats(rows, command),
  ];

  await updateShopAnalytics(visit());

  expect(commands).toHaveLength(2);
  expect(commands[1].updates[0].upsert).toBe(false);
  expect(rows).toHaveLength(1);
  expect(rows[0].countryStats.Egypt).toBe(2);
});

it("logs a refusal with the server's code and wording, not only the bound", async () => {
  // The caller only sees a boolean, so without this line a systematic refusal is
  // diagnosed from "did not match or was refused after 3 attempts", which names no
  // cause. That is what hid the code-40 conflict behind a cap miss.
  const logged = jest.spyOn(console, "error").mockImplementation(() => {});
  answers = Array.from({ length: MAX_INCREMENT_ATTEMPTS }, () => ({
    n: 0,
    writeErrors: [{ index: 0, code: 40, errmsg: "Updating the path 'totalVisitors' would create a conflict at 'totalVisitors'" }],
  }));

  await expect(updateShopAnalytics(visit())).rejects.toThrow(/did not match or was refused/);

  const lines = logged.mock.calls.map((call) => String(call[0]));
  expect(lines.some((line) => line.includes("code 40") && line.includes("would create a conflict"))).toBe(true);
  expect(lines.some((line) => line.includes(SHOP))).toBe(true);
  logged.mockRestore();
});
