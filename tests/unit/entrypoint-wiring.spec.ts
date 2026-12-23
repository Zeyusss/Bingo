// Row 1178: the entrypoint's guards are tested where the doing lives, and untested
// where they are wired.
//
// Four shapes, each one a line that makes a guard or a job exist in production:
// the nine boot index assertions, the boot env list, the job module imports and the
// cron locks. Every one of them has a spec for the function it calls and none for
// the call, so deleting a single line leaves the suite green. Measured, not assumed:
// with the case-sweep lock at case-sweep.job.ts:337 deleted, the four specs covering
// that file passed 44 of 44; and the shop-refund-index unit spec never reads main.ts,
// so removing the assertShopRefundIndex call at main.ts:138 leaves its 7 cases green.
//
// Driving the entrypoint needs a database, redis and the scheduler, so this is a
// source pin, the shape tests/unit/seller-ledger-repair-wiring.spec.ts:12-19 and
// tests/unit/recovery-sweep-wiring.spec.ts already use. What it pins is the line
// itself. A pin that stays green when its line is deleted is the defect it was
// written to catch, so every shape below was checked by deleting the line and
// watching this spec fail.
import { readFileSync } from "fs";
import { join } from "path";

const read = (rel: string) => readFileSync(join(__dirname, "../..", rel), "utf8");

const mainSource = read("apps/order-service/src/main.ts");

/** Everything up to the listen call. A guard after it has not guarded the boot. */
const listenAt = mainSource.indexOf("app.listen(");
const beforeListen = mainSource.slice(0, listenAt);

describe("the boot index assertions", () => {
  // Each of these refuses to start the service over a database the deploy never
  // pushed, and each one is the only thing that does. The functions are covered by
  // their own specs; nothing covered that they run.
  const calls = [
    "await assertCouponUsageIndex(prisma)",
    "await assertWithdrawalIndexes(prisma)",
    "await assertLedgerEntryIndex(prisma)",
    "await assertLedgerRefusalIndex(prisma)",
    "await assertChargebackDisputeIndex(prisma)",
    "await assertShopRefundIndex(prisma)",
    "await assertWithdrawalReferenceIndex(prisma)",
    "await readOrderNumberIndex(prisma)",
    "await assertOpenCaseIndex(prisma)",
  ];

  for (const call of calls) {
    const name = call.replace("await ", "").replace("(prisma)", "");
    it(`runs ${name} before the service listens`, () => {
      expect(listenAt).toBeGreaterThan(-1);
      expect(beforeListen).toContain(call);
    });
  }

  it("runs all nine inside start(), where the listen is", () => {
    const startAt = mainSource.indexOf("const start = async () => {");
    expect(startAt).toBeGreaterThan(-1);
    for (const call of calls) {
      expect(mainSource.indexOf(call)).toBeGreaterThan(startAt);
    }
  });

  // The counter seed is the one probe that writes, and it moved out of the index read when the
  // gather started deferring writes: a boot that is going to refuse must not have seeded
  // anything. Pinned where it is called, because a seed put back inside the read would run on a
  // failing boot again.
  it("keeps the counter seed in the half that runs only when nothing is missing", () => {
    expect(beforeListen).toContain("await seedOrderNumberCounter(prisma)");
    expect(beforeListen).toContain("apply: async () =>");
    // And the index read is the check, not the write.
    expect(mainSource).toContain("check: async () =>\n          `orders (orderNumber) partial unique index in place: ${await readOrderNumberIndex(prisma)}`");
  });

  // And they run as a set rather than one after another with the first failure thrown: the line
  // that makes that true is this one, and without it a fresh database is back to one refusal per
  // boot. Deleting it leaves every case above green, which is why it is pinned here.
  it("hands all of them to one gather that refuses once", () => {
    const startAt = mainSource.indexOf("const start = async () => {");
    expect(beforeListen).toContain("await requireIndexesAtBoot(");
    expect(mainSource.indexOf("await requireIndexesAtBoot(")).toBeGreaterThan(startAt);
  });
});

describe("the boot env list", () => {
  // requireEnv names the secrets the service refuses to start without. The helper
  // is covered by require-env.spec.ts and the deploy script's own list by
  // deploy-env.spec.ts. Neither reads this line, so a name dropped from it is
  // silent: the service boots without the secret and refuses every write it guards.
  const call = mainSource.match(/requireEnv\(([\s\S]*?)\);/);
  const names = call ? call[1] : "";

  it("asks for the secrets at boot", () => {
    expect(call).not.toBeNull();
  });

  const secrets = [
    "DATABASE_URL",
    "ACCESS_TOKEN_SECRET",
    "REFRESH_TOKEN_SECRET",
    "INTERNAL_SERVICE_TOKEN",
    "EMAIL_UNSUBSCRIBE_SECRET",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
  ];

  for (const secret of secrets) {
    it(`refuses to boot without ${secret}`, () => {
      expect(names).toContain(`"${secret}"`);
    });
  }
});

describe("the job modules this process registers", () => {
  // These imports are the registration. Without one the module never loads, its
  // jobs never reach the registry, and the sweep stops running in production while
  // its own spec, which imports the module directly, stays green.
  const modules = [
    "./jobs/order-lifecycle.job",
    "./jobs/order-notifications.job",
    "./jobs/case-sweep.job",
    "./jobs/case-release-sweep.schedule",
    "./jobs/seller-ledger-repair.schedule",
  ];

  for (const module of modules) {
    it(`imports ${module} for its side effect`, () => {
      expect(mainSource).toContain(`import '${module}';`);
    });
  }
});

describe("the cron locks that keep one sweep at a time", () => {
  const files = [
    "apps/order-service/src/jobs/case-sweep.job.ts",
    "apps/order-service/src/jobs/case-release-sweep.schedule.ts",
    "apps/order-service/src/jobs/order-lifecycle.job.ts",
    "apps/order-service/src/jobs/order-notifications.job.ts",
    "apps/order-service/src/jobs/seller-ledger-repair.schedule.ts",
  ];

  for (const file of files) {
    it(`${file} takes a lock for every job it schedules`, () => {
      const source = read(file);
      const jobs = source.match(/scheduleJob\(/g)?.length ?? 0;
      const locks = source.match(/acquireCronLock\(/g)?.length ?? 0;
      expect(jobs).toBeGreaterThan(0);
      expect(locks).toBe(jobs);
    });
  }

  // The lock has to come before the work it guards, or two sweeps run at once and a
  // release counted twice is money. The anchor is the call each job makes first.
  const ordered = [
    { file: "apps/order-service/src/jobs/case-sweep.job.ts", lock: "case-sweep", work: "await runCaseSweep()" },
    { file: "apps/order-service/src/jobs/case-sweep.job.ts", lock: "reconciliation-sweep", work: "await escalateReconciliation()" },
    { file: "apps/order-service/src/jobs/case-sweep.job.ts", lock: "help-notify-sweep", work: "await retryHelpRequestNotifications()" },
    { file: "apps/order-service/src/jobs/case-release-sweep.schedule.ts", lock: "case-release-sweep", work: "await releaseClosedCaseOrders()" },
    // A repair of a decided dispute the crash left unapplied: the lock has to be held before
    // the sweep reads a row, or two instances describe the same work twice.
    { file: "apps/order-service/src/jobs/order-lifecycle.job.ts", lock: "order-dispute-writes-sweep", work: "await deps.sweep()" },
  ];

  for (const { file, lock, work } of ordered) {
    it(`${lock} is taken before its sweep starts`, () => {
      const source = read(file);
      // Either quote style: the files that use this spec's anchors are written in double
      // quotes and order-lifecycle.job.ts in single ones, and a lock the anchor cannot find
      // is a lock this case would silently stop checking.
      const doubleQuoted = source.indexOf(`acquireCronLock("${lock}"`);
      const lockAt = doubleQuoted !== -1 ? doubleQuoted : source.indexOf(`acquireCronLock('${lock}'`);
      const workAt = source.indexOf(work);
      expect(lockAt).toBeGreaterThan(-1);
      expect(workAt).toBeGreaterThan(-1);
      expect(lockAt).toBeLessThan(workAt);
    });
  }
});
