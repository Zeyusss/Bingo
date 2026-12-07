// A fresh deployment comes up healthy and has no staff account: the first admin
// is a row created by hand (DEPLOY.md section 2e), and until it exists the
// dashboard answers "Invalid email or password" to the only person who could
// create it. That reads like a typo, not a missing step.
//
// The rule pinned here: one advisory line at boot when the database has no admin
// row, and nothing at all - no log, no exit - in any other state, including a
// database that cannot answer.

const count = jest.fn();

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { count: (...args: any[]) => count(...args) } },
}));

import { NO_ADMIN_WARNING, warnIfNoAdmin } from "../../apps/api-gateway/src/libs/no-admin-warning";

beforeEach(() => {
  count.mockReset();
  count.mockResolvedValue(0);
});

it("warns once, and points at the step that fixes it", async () => {
  const log = jest.fn();

  await expect(warnIfNoAdmin(log)).resolves.toBe(true);

  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(NO_ADMIN_WARNING);
  expect(NO_ADMIN_WARNING).toContain("DEPLOY.md section 2e");
  // Said out loud in the line itself, so nobody later turns it into a hard stop.
  expect(NO_ADMIN_WARNING).toContain("advisory");
});

it("says nothing when an admin row exists", async () => {
  const log = jest.fn();
  count.mockResolvedValue(1);

  await expect(warnIfNoAdmin(log)).resolves.toBe(false);

  expect(log).not.toHaveBeenCalled();
});

it("counts admin rows that are not soft-deleted, and nothing else", async () => {
  // A soft-deleted row cannot sign in and is invisible to the staff screen. A
  // blocked one is left in the count deliberately: it is still listed there, so
  // it is not the dead end this line is about.
  await warnIfNoAdmin(jest.fn());

  expect(count).toHaveBeenCalledWith({
    where: { role: "admin", isDeleted: false },
  });
});

it("stays quiet, and does not fail the boot, when the database cannot answer", async () => {
  const log = jest.fn();
  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  count.mockRejectedValue(new Error("no connection"));

  await expect(warnIfNoAdmin(log)).resolves.toBe(false);

  expect(log).not.toHaveBeenCalled();
  // Advisory means advisory: a check that could not run is not a reason to stop.
  expect(process.exitCode).toBeUndefined();
  process.exitCode = savedExitCode;
});
