// Row 867. The device map is keyed by whatever label the client sent, and a key is
// stored as a field name in one Mongo document per shop. MAX_DEVICES bounds how many
// keys that document holds; nothing bounded how long one is, so a single visit
// carrying a megabyte label wrote a megabyte field name, and two hundred of those is
// the 16 MB ceiling the map was capped to stay under.
//
// The bound is on keys a write would create. A key the row already holds is
// incremented as it is stored, however long it is, because nothing rewrites a
// document's existing keys: a label stored before the bound existed keeps counting
// under its own name instead of splitting into a cut copy of itself.
const rows: any[] = [];
const SHOP = "aaaaaaaaaaaaaaaaaaaaaaaa";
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
        return applyShopStats(rows, command);
      }),
    },
  };
});

import {
  updateShopAnalytics,
  MAX_DEVICE_LABEL,
} from "../../apps/kafka-service/src/services/analytics.service";

const visit = (device: string) => ({
  action: "shop_visit",
  shopId: SHOP,
  country: "Egypt",
  city: "Cairo",
  device,
});

const deviceKeys = () => Object.keys(rows[0].deviceStats as Record<string, number>);

beforeEach(() => {
  rows.length = 0;
  commands.length = 0;
});

it("stores a long device label no longer than the bound, on the insert and on the increment", async () => {
  // The label the platform's own client would never send: five thousand characters.
  // The first call creates the shop's row (the insert path builds the key), the
  // second increments it (the update path builds the key again).
  const long = `mobile - Android 14 - Chrome Mobile ${"9".repeat(5000)}`;

  await updateShopAnalytics(visit(long));
  await updateShopAnalytics(visit(long));

  // The assertion that carries the fix: today the stored key is the whole label.
  const keys = deviceKeys();
  expect(keys).toHaveLength(1);
  expect(keys[0].length).toBe(MAX_DEVICE_LABEL);
  expect(rows[0].deviceStats[keys[0]]).toBe(2);
  // Cut, not dropped: the device card classifies a key by the words in it, and the
  // device type is the first word.
  expect(keys[0].startsWith("mobile - Android 14")).toBe(true);
});

it("keeps counting a device key the row already holds above the bound", async () => {
  // A row written before the bound existed. The same label arriving again must add
  // to that key, not start a second, cut one: the row is not rewritten, so the old
  // key is where this device's count lives.
  const long = `mobile - iOS 17 - Safari 17 ${"9".repeat(5000)}`;
  rows.push({
    shopId: SHOP,
    totalVisitors: 0,
    countryStats: {},
    cityStats: {},
    geoStats: {},
    deviceStats: { [long]: 3 },
    updatedAt: new Date(1),
  });

  await updateShopAnalytics(visit(long));

  expect(rows[0].deviceStats[long]).toBe(4);
  expect(deviceKeys()).toHaveLength(1);
});

it("stores a label of exactly the bound whole", async () => {
  const exact = `mobile - ${"x".repeat(MAX_DEVICE_LABEL - "mobile - ".length)}`;
  expect(exact.length).toBe(MAX_DEVICE_LABEL);

  await updateShopAnalytics(visit(exact));

  expect(deviceKeys()).toEqual([exact]);
});

it("never cuts a surrogate pair in half", async () => {
  // The bound falls between the two code units of an emoji. Half a character is not
  // a label, and Mongo would store it as a different key from the one counted here.
  const label = `${"x".repeat(MAX_DEVICE_LABEL - 1)}\u{1f600}tail`;

  await updateShopAnalytics(visit(label));

  const key = deviceKeys()[0];
  expect(key.length).toBe(MAX_DEVICE_LABEL - 1);
  const last = key.charCodeAt(key.length - 1);
  expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
});
