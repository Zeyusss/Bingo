// The name a monitor would guess is the name the record lands under, and a missing record
// is not the same answer as a job that has never run.
//
// The schedule publishes `seller-ledger-repair` and the run is recorded under
// `seller_ledger_repair`, which is how every scheduled job in the services is written. That
// join used to live in the admin dashboard alone, so a lookup made from the schedule's own
// name got an empty key, and an empty key reads exactly like a job that never ran. The rule
// now sits beside the keys it names, and the reader that uses it answers with the state
// rather than with a null that means three different things.
jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, string>();
  const members = new Set<string>();
  const api = {
    __store: store,
    __members: members,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    }),
    sismember: jest.fn(async (_key: string, member: string) => members.has(member)),
    sadd: jest.fn(async (_key: string, member: string) => {
      members.add(member);
      return 1;
    }),
  };
  return { __esModule: true, default: api, ...api };
});

import redis from "@packages/libs/redis";
import {
  canonicalJobId,
  getLastRunOfSchedule,
  recordJobRun,
} from "@packages/libs/job-runs";

const store = (redis as any).__store as Map<string, string>;
const members = (redis as any).__members as Set<string>;

beforeEach(() => {
  store.clear();
  members.clear();
  (redis as any).get.mockClear();
});

const RUN = {
  status: "Success" as const,
  startedAt: "2026-12-11T08:00:00.000Z",
  durationMs: 1200,
};

it("finds the record when asked for the name the schedule publishes", async () => {
  // The job writes through the record name; the reader asks with the schedule's.
  await recordJobRun("seller_ledger_repair", RUN);

  const found = await getLastRunOfSchedule("seller-ledger-repair");

  expect(found.state).toBe("ran");
  expect(found.state === "ran" && found.run.startedAt).toBe(RUN.startedAt);
  expect(found.jobId).toBe("seller_ledger_repair");
});

it("says a job has never run when nothing was ever recorded for it", async () => {
  const found = await getLastRunOfSchedule("seller-ledger-repair");
  expect(found.state).toBe("never_ran");
});

it("says the record is missing, not that the job never ran, when one was recorded before", async () => {
  // A job that has recorded a run before and has no key now lost its record; calling that
  // "never ran" would be a lie about a job that has worked.
  members.add("seller_ledger_repair");
  const found = await getLastRunOfSchedule("seller-ledger-repair");
  expect(found.state).toBe("record_missing");
});

it("says the record could not be read rather than that the job never ran", async () => {
  (redis as any).get.mockRejectedValueOnce(new Error("redis is down"));
  const found = await getLastRunOfSchedule("seller-ledger-repair");
  expect(found.state).toBe("unreadable");
  expect(found.state === "unreadable" && found.error).toContain("redis is down");
});

it("keeps the four cart jobs on their own record names", () => {
  // The separator alone does not join these: they record under the display table's name.
  expect(canonicalJobId("cart-daily-reminder")).toBe("abandoned_cart_daily_reminder");
  expect(canonicalJobId("cart-followup-reminder")).toBe("abandoned_cart_followup_reminder");
  expect(canonicalJobId("cart-weekly-cleanup")).toBe("abandoned_cart_weekly_cleanup");
  expect(canonicalJobId("cart-monthly-cleanup")).toBe("abandoned_cart_monthly_cleanup");
});

it("leaves an id that is already a record name alone", () => {
  expect(canonicalJobId("seller_ledger_repair")).toBe("seller_ledger_repair");
  expect(canonicalJobId("order_mark_abandoned")).toBe("order_mark_abandoned");
});
