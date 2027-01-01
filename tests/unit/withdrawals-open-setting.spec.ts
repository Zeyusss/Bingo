// Whether withdrawals are open, read from the admin setting at the moment of the decision.
//
// This is the order service's one read of `site_config.withdrawalsOpen`, and the thing worth pinning
// is the direction every failure answers: only a stored `true` opens the door. A fresh row, a row an
// admin closed, a row holding something this platform cannot read, and a read that threw are four
// different reasons and one answer, because the wrong direction here pays money out on the strength
// of a value nobody could read.
//
// The three readable states are also asserted apart from each other: the console prints a different
// sentence for "nobody has opened this yet" than for "somebody closed it", and a read that collapsed
// them would make the screen say the wrong one.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { site_config: { findFirst: jest.fn() } },
}));
jest.mock("@packages/libs/logs/structured-logger", () => {
  // One object for the process, the way the real module hands out one logger per name: a mock that
  // built a new one per call would leave the module under test logging into an object no case can see.
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});

import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { currentWithdrawalsOpen } from "../../apps/order-service/src/utils/withdrawals-open";

const findFirst = (prisma as any).site_config.findFirst as jest.Mock;
const logger = createLogger("order-service") as any;

beforeEach(() => {
  jest.clearAllMocks();
  // A readable answer clears the module's "already complained" marker, so each case starts from the
  // same place whatever the previous one left behind.
});

it("is open when the admin setting says so", async () => {
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: true });
  await expect(currentWithdrawalsOpen()).resolves.toBe(true);
  expect(findFirst).toHaveBeenCalledWith({ select: { withdrawalsOpen: true } });
  expect(logger.error).not.toHaveBeenCalled();
});

it("is closed when an admin closed it", async () => {
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: false });
  await expect(currentWithdrawalsOpen()).resolves.toBe(false);
  expect(logger.error).not.toHaveBeenCalled();
});

it("is closed when nobody has set it, and says nothing: that is a state, not a fault", async () => {
  // A fresh deploy. Closed by the default rather than by a decision, and no log line - an operator
  // reading the log of a new deployment should not find an error where the answer is "not yet".
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: null });
  await expect(currentWithdrawalsOpen()).resolves.toBe(false);
  findFirst.mockResolvedValueOnce(null);
  await expect(currentWithdrawalsOpen()).resolves.toBe(false);
  expect(logger.error).not.toHaveBeenCalled();
});

it("is closed when the row holds something it cannot read, and names the value once", async () => {
  findFirst.mockResolvedValue({ withdrawalsOpen: "true" });
  await expect(currentWithdrawalsOpen()).resolves.toBe(false);
  await expect(currentWithdrawalsOpen()).resolves.toBe(false);
  // Once for this value, not once per wallet read: the warning has to survive being useful.
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(String(logger.error.mock.calls[0][0])).toContain("string true");
  expect(String(logger.error.mock.calls[0][0])).toContain("closed");
});

it("is closed when the read fails, and does not open on the strength of a read that did not happen", async () => {
  // The withdrawal minimum beside this module answers the platform default when its read fails, so
  // that an outage does not refuse every request. This one cannot: a default that opens the door is
  // the wrong way to be wrong during an outage, and a seller reading "not open" and trying later
  // costs nothing next to a payout made on a value nothing returned.
  findFirst.mockRejectedValueOnce(new Error("connection reset"));
  await expect(currentWithdrawalsOpen()).resolves.toBe(false);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(String(logger.error.mock.calls[0][0])).toContain("connection reset");
});

it("complains again about a different value, and stops complaining once a read works", async () => {
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: 1 });
  await currentWithdrawalsOpen();
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: "false" });
  await currentWithdrawalsOpen();
  expect(logger.error).toHaveBeenCalledTimes(2);

  // Fixed. The next breakage is a new warning rather than one this process has already spent.
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: true });
  await expect(currentWithdrawalsOpen()).resolves.toBe(true);
  findFirst.mockResolvedValueOnce({ withdrawalsOpen: "false" });
  await currentWithdrawalsOpen();
  expect(logger.error).toHaveBeenCalledTimes(3);
});
