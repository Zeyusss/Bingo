// PROOF CASE for #941 at 94f6d4a4 (row 428). Not a fix, not for the PR.
//
// The commit that turns the duplicate-key log down computes its predicate with
// `answer.writeErrors.every(...)` on the insert path. The refusal block is entered
// when `refused || unacknowledged`, and `unacknowledged` alone leaves writeErrors
// undefined, so an insert answered only by a writeConcernError reads `.every` of
// undefined and throws - turning a logged refusal into a rejected event.
const runCommand = jest.fn();
const findUnique = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shopAnalytics: { findUnique: (...a: any[]) => findUnique(...a) },
    uniqueShopVisitors: { create: jest.fn(), update: jest.fn() },
    $runCommandRaw: (...a: any[]) => runCommand(...a),
  },
}));

import { updateShopAnalytics } from "../../apps/kafka-service/src/services/analytics.service";

const SHOP = "5f0000000000000000000001";

beforeEach(() => {
  runCommand.mockReset();
  findUnique.mockReset().mockResolvedValue(null); // no row yet, so the insert path runs
});

it("reaches the terminal error, not a TypeError, when an insert is only unacknowledged", async () => {
  runCommand.mockResolvedValue({
    n: 0,
    writeConcernError: { code: 64, errmsg: "waiting for replication timed out" },
    ok: 1,
  });

  let error: any = null;
  try {
    await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "Egypt" });
  } catch (e) {
    error = e;
  }

  // eslint-disable-next-line no-console
  console.log(
    "DIAG commands:", runCommand.mock.calls.length,
    "| error:", error?.constructor?.name, "|", String(error?.message ?? "(none)").slice(0, 140),
  );

  expect(String(error?.message ?? "")).not.toMatch(/Cannot read properties of undefined/);
  expect(String(error?.message ?? "")).toMatch(/did not match or was refused/);
});

it("still treats a duplicate-key insert as the race and retries", async () => {
  runCommand.mockResolvedValueOnce({
    n: 0,
    writeErrors: [{ index: 0, code: 11000, errmsg: "E11000 duplicate key error" }],
    ok: 1,
  });
  findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
    countryStats: { Egypt: 1 },
    cityStats: {},
    geoStats: {},
    deviceStats: {},
  });
  runCommand.mockResolvedValueOnce({ n: 1, ok: 1 });

  await updateShopAnalytics({ shopId: SHOP, action: "product_view", country: "Egypt" });

  expect(runCommand.mock.calls.length).toBe(2);
  expect(runCommand.mock.calls[1][0].update).toBe("shopAnalytics");
});
