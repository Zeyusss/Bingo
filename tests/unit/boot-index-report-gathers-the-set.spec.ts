// A fresh database gets one refusal that names every missing index, not one per boot.
//
// Measured on a clean database on 18 Dec: `prisma db push` created 57 collections, and the order
// service then refused to start three times in a row, each refusal naming one missing index, and
// it came up only after four scripts had run. The restarts are the visible cost. The one that
// matters is the boot that succeeds before a later check runs, leaving a service up on a database
// missing the index that check was about - which is the shape of whichever index was added last.
//
// So the probes run as a set: every one is evaluated, the successes are logged as they always
// were, and the failures are collected into one refusal that keeps each probe's own sentence -
// which is where the script that creates that index is named.
//
// Two things the gather must not do, and both are cases below rather than intentions:
//
// - It must not report a probe that failed to check as a missing prerequisite. Measured: a probe
//   throwing "connect ECONNREFUSED 127.0.0.1:27017" among two that passed produced "1 of 3
//   database prerequisites are missing ... Each line names the script or deploy step for the index
//   it is about", which sends a person to run an index script over a database they cannot reach.
//   Only `IndexPrerequisiteError` is collected; anything else is rethrown unchanged.
// - It must not write on a boot that is going to refuse. The order-number probe seeds a counter,
//   and before the gather a missing coupon index aborted the boot before that probe was reached.
//   So the reads happen first and the writes only once every check has passed.
import {
  IndexPrerequisiteError,
  requireIndexesAtBoot,
  type IndexProbe,
} from "../../apps/order-service/src/utils/boot-index-report";

const missing = (what: string, sentence: string): IndexProbe => ({
  what,
  check: async () => {
    throw new IndexPrerequisiteError(sentence);
  },
});

const present = (what: string, line: string): IndexProbe => ({
  what,
  check: async () => line,
});

const log = jest.fn();

beforeEach(() => {
  log.mockReset();
});

it("evaluates every probe and refuses once, naming each missing index with its own sentence", async () => {
  const evaluated: string[] = [];
  const probes: IndexProbe[] = [
    present("coupon_user_usage unique index", "coupon_user_usage unique index in place: one"),
    {
      what: "withdrawal_requests (shopId, payoutReference) partial unique index",
      check: async () => {
        evaluated.push("withdrawal reference");
        throw new IndexPrerequisiteError(
          "Run `node scripts/create-withdrawal-reference-index.mjs` before starting the service.",
        );
      },
    },
    {
      what: "orders (orderNumber) partial unique index",
      check: async () => {
        evaluated.push("order number");
        throw new IndexPrerequisiteError(
          "Run `node scripts/create-order-number-index.mjs` before starting the service.",
        );
      },
    },
    present("ledger_entries unique index", "ledger_entries unique index in place: two"),
    {
      what: "chargeback_disputes unique index",
      check: async () => {
        evaluated.push("chargeback dispute");
        throw new IndexPrerequisiteError("the deploy creates it; the image does not.");
      },
    },
  ];

  await expect(requireIndexesAtBoot(probes, log)).rejects.toThrow(/refuses to start: 3 of 5/);

  // The whole set was evaluated, including the probe after the first failure - that is the
  // property a fresh database needs, and the one the old shape could not give.
  expect(evaluated).toEqual(["withdrawal reference", "order number", "chargeback dispute"]);
  // The two that were in place still logged, so a half-provisioned database says what it has.
  expect(log.mock.calls.map(([line]) => line)).toEqual([
    "coupon_user_usage unique index in place: one",
    "ledger_entries unique index in place: two",
  ]);

  const message = await requireIndexesAtBoot(probes, log).catch((error: Error) => error.message);
  // Each refusal carries the name of the index it is about and the sentence its own probe wrote,
  // which is where the script is named.
  expect(message).toContain("1. withdrawal_requests (shopId, payoutReference) partial unique index:");
  expect(message).toContain("`node scripts/create-withdrawal-reference-index.mjs`");
  expect(message).toContain("2. orders (orderNumber) partial unique index:");
  expect(message).toContain("`node scripts/create-order-number-index.mjs`");
  expect(message).toContain("3. chargeback_disputes unique index: the deploy creates it");
  // And it says the list is the whole set, which is the fact the person provisioning needs.
  expect(message).toContain("This boot checked all of them, so the list below is the whole set");
});

// The row that asked for this: eight probes awaited in sequence, so a database that is unreachable
// rather than merely unindexed waited out the driver's connect timeout once per probe before the
// service refused. This case does not measure elapsed time - a wall-clock assertion on a
// concurrency change is the one that goes flaky and gets deleted - it measures the property that
// makes the time collapse: every check is in flight before the first one is awaited.
it("starts every probe before it awaits the first, so an unreachable database costs one connect timeout", async () => {
  const total = 10;
  let started = 0;
  let releaseAll!: () => void;
  const everyProbeStarted = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });

  const probes: IndexProbe[] = Array.from({ length: total }, (_unused, index) => ({
    what: `probe ${index + 1}`,
    check: async () => {
      started += 1;
      if (started === total) releaseAll();
      // Each probe waits for the last one to start. A gather that awaits a probe before starting
      // the next can never reach the tenth start, so it never returns from here - the shape this
      // case exists to refuse, and it refuses it by hanging rather than by a number that could be
      // satisfied by a fast machine.
      await everyProbeStarted;
      return `probe ${index + 1} in place`;
    },
  }));

  await expect(requireIndexesAtBoot(probes, log)).resolves.toBeUndefined();
  expect(started).toBe(total);
  // And the lines still come out in declaration order, which is the order a reviewer measured.
  expect(log.mock.calls.map(([line]) => line)).toEqual(
    Array.from({ length: total }, (_unused, index) => `probe ${index + 1} in place`),
  );
});

it("numbers the refusals in declaration order even when they settle in another", async () => {
  const probes: IndexProbe[] = [
    {
      what: "coupon_user_usage unique index",
      check: async () => {
        // First in the list and last to settle, so a gather that numbers refusals as they arrive
        // puts the third probe at 1.
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new IndexPrerequisiteError("Run `npx prisma db push` before starting the service.");
      },
    },
    present("ledger_entries unique index", "ledger_entries unique index in place: one"),
    {
      what: "chargeback_disputes unique index",
      check: async () => {
        throw new IndexPrerequisiteError("the deploy creates it; the image does not.");
      },
    },
  ];

  // Captured rather than `.catch`ed: the gather resolves to void, so `.catch` types as
  // `string | void` and every assertion below that reads the message has to narrow it first.
  let message = "";
  try {
    await requireIndexesAtBoot(probes, log);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain("2 of 3");
  // The probe that settled first is numbered first, and the one that settled last is numbered
  // after it: the numbering is the declaration's, not `allSettled`'s.
  expect(message).toContain("1. coupon_user_usage unique index: Run `npx prisma db push`");
  expect(message).toContain("2. chargeback_disputes unique index: the deploy creates it");
  // Stated the other way round as well, because either number alone can be right by accident: the
  // probe that settled FIRST is the second line.
  expect(message).not.toContain("1. chargeback_disputes");
  expect(message.indexOf("1. coupon_user_usage")).toBeLessThan(
    message.indexOf("2. chargeback_disputes"),
  );
  // The probe that answered still logged, so a half-provisioned database says what it has.
  expect(log.mock.calls.map(([line]) => line)).toEqual(["ledger_entries unique index in place: one"]);
});

it("starts when every probe answers, logging one line each in the order they ran", async () => {
  const probes = [
    present("a", "a in place"),
    present("b", "b in place"),
    present("c", "c in place"),
  ];

  await expect(requireIndexesAtBoot(probes, log)).resolves.toBeUndefined();
  expect(log.mock.calls.map(([line]) => line)).toEqual([
    "a in place",
    "b in place",
    "c in place",
  ]);
});

it("rethrows a probe that could not check, rather than reporting it as a missing index", async () => {
  const probes: IndexProbe[] = [
    present("coupon_user_usage unique index", "coupon_user_usage unique index in place: one"),
    {
      what: "ledger_entries unique index",
      check: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:27017");
      },
    },
    present("ledger_refusals unique index", "ledger_refusals unique index in place: two"),
  ];

  // The connection failure is the boot's failure, not a provisioning instruction: the message a
  // person sees has to be the one that says the database is unreachable.
  await expect(requireIndexesAtBoot(probes, log)).rejects.toThrow(/ECONNREFUSED/);
  const message = await requireIndexesAtBoot(probes, log).catch((error: Error) => error.message);
  expect(message).not.toMatch(/refuses to start/);
  expect(message).not.toMatch(/create-.*index\.mjs/);
});

it("does not write when the boot is going to refuse", async () => {
  const seeded = jest.fn(async () => "order_number_counter seeded");
  const probes: IndexProbe[] = [
    missing(
      "coupon_user_usage unique index",
      "Run `npx prisma db push` before starting the service.",
    ),
    {
      what: "orders (orderNumber) partial unique index",
      check: async () => "orders (orderNumber) partial unique index in place: one_number_per_order",
      apply: seeded,
    },
  ];

  await expect(requireIndexesAtBoot(probes, log)).rejects.toThrow(/refuses to start: 1 of 2/);
  // The read that seeds a counter would have run before the gather existed, because the coupon
  // probe threw first. A refusal must not leave a write behind that the old boot never made.
  expect(seeded).not.toHaveBeenCalled();
});

it("runs the one write only after every check has passed, and logs its line last", async () => {
  const order: string[] = [];
  const probes: IndexProbe[] = [
    {
      what: "a",
      check: async () => {
        order.push("check a");
        return "a in place";
      },
    },
    {
      what: "b",
      check: async () => {
        order.push("check b");
        return "b in place";
      },
      apply: async () => {
        order.push("apply b");
        return "b seeded";
      },
    },
  ];

  await expect(requireIndexesAtBoot(probes, log)).resolves.toBeUndefined();
  expect(order).toEqual(["check a", "check b", "apply b"]);
  expect(log.mock.calls.map(([line]) => line)).toEqual(["a in place", "b in place", "b seeded"]);
});
