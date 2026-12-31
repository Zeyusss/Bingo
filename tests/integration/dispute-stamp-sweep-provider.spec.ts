// What the dispute-stamp sweep does with a provider that answers.
//
// The sweep's unit spec drives it with a double, which proves the arithmetic and says
// nothing about the request it builds or what it does with the shape the provider really
// answers. This one starts the Stripe stand-in as its own process, points a real Stripe
// client at it, and drives the three outcomes the sweep distinguishes: a dispute the
// provider reports as won, a dispute it reports as lost, and a payment with no dispute.
//
// What it does not prove: the intents here are fixture ids, and the real provider would
// answer 404 for them. This is the code path against a stand-in, not against Stripe.
//
// What this is not: a fix to the sweep. The sweep was never broken. Before #1585 the
// stand-in had no `GET /v1/disputes` route, so every ask answered 404 and every payment on
// the page read as failed - the page's own `asked > 0 && failed === asked` rule then turned
// the run Failed, which is that rule working rather than a second defect. The other sweep
// named in the row that filed this, `case_release_sweep`, is not a failing sweep either: its
// unset start is a deliberate gate, and "fixing" it would remove the gate.
import { spawn, type ChildProcess } from "child_process";
import Stripe from "stripe";
import { stripeClientOptions } from "@packages/libs/stripe/client";
import prisma from "@packages/libs/prisma";
import { stampDisputesTheWebhookMissed } from "../../apps/order-service/src/utils/dispute-stamp-sweep";
import { syncSellerLedgerQuietly } from "../../apps/order-service/src/utils/seller-ledger-write";
// This file removes the orders it created, so it has to prove it is pointed at a test
// database first: the name is the only thing in a connection string that says so.
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const PORT = 12112;
const BASE = `http://127.0.0.1:${PORT}`;

const WON_INTENT = "pi_stub_sweep_won";
const LOST_INTENT = "pi_stub_sweep_lost";
const NONE_INTENT = "pi_stub_sweep_none";
const INTENTS = [WON_INTENT, LOST_INTENT, NONE_INTENT];

const startStub = async (): Promise<ChildProcess> => {
  const child = spawn(process.execPath, ["tests/e2e/stripe-stub-serve.mjs"], {
    env: { ...process.env, STRIPE_STUB_PORT: String(PORT) },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/__calls`);
      if (response.ok) return child;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("the stripe stand-in did not start");
};

const seedDisputes = async (intentId: string, disputes: Array<Record<string, unknown>>) => {
  const response = await fetch(`${BASE}/__seed/disputes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payment_intent: intentId, disputes }),
  });
  if (!response.ok) throw new Error(`seeding ${intentId} failed: ${response.status}`);
  return (await response.json()) as { seeded: number };
};

const stripeClient = () => {
  process.env.STRIPE_API_HOST = "127.0.0.1";
  process.env.STRIPE_API_PORT = String(PORT);
  process.env.STRIPE_API_PROTOCOL = "http";
  return new Stripe(process.env.STRIPE_SECRET_KEY!, stripeClientOptions());
};

const runSweep = async () => {
  const lines: string[] = [];
  const logger = {
    info: (...args: any[]) => lines.push(`info ${args.join(" ")}`),
    warning: (...args: any[]) => lines.push(`warn ${args.join(" ")}`),
    error: (...args: any[]) => lines.push(`error ${args.join(" ")}`),
  };
  const result = await stampDisputesTheWebhookMissed(
    {
      orders: prisma.orders as any,
      disputes: (stripeClient() as any).disputes,
      // The sweep recomputes each stamped row's loss figure from the ledger (row 2054), so its
      // dependencies carry the ledger too. The real client's model, not a stand-in: the rollup reads it
      // with the same `findMany` the job passes.
      ledger: prisma.ledger_entries as any,
      // The repair pass reads each stamped row's dispute record to learn whether the bank actually kept the money
      // before it writes a debit, so the deps carry that model too - the real one, as the job passes it.
      disputeRows: prisma.chargeback_disputes as any,
      // And the wallet sync the repair writes a missing debit through, again the job's own writer: a debit invented
      // from the figure under repair is the fault the pass exists to undo, so the amount has to come from the record.
      syncLedger: (orderId: string) => syncSellerLedgerQuietly(orderId, logger),
      logger,
    },
    { page: 100 }
  );
  return { result, lines };
};

// A queued-refund order of this schema, written by Prisma so the fixture cannot be a
// shape the model would refuse. Its own checkout id, because the orders collection is
// unique on (sessionId, shopId).
const makeQueuedOrder = (intentId: string, suffix: string) =>
  (prisma as any).orders.create({
    data: {
      stateVersion: 0,
      shopId: "6b1afe1dae55aa51c5f74c63",
      userId: "6b1afe1dae55aa51c5f74c64",
      products: [],
      total: 80,
      status: "Paid",
      isDeleted: false,
      refundStatus: "pending",
      paymentIntentId: intentId,
      sessionId: `cs_stub_sweep_${suffix}`,
      platformFeeMinor: 0,
      notifyAttempts: 0,
      paymentFailureCount: 0,
    },
  });

describe("the dispute stamp sweep against the provider stand-in", () => {
  let stub: ChildProcess;
  const fixtures: string[] = [];
  let stampedOrderId = "";

  beforeAll(async () => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/dispute-stamp-sweep-provider.spec.ts",
    );
    stub = await startStub();
    // A won dispute and a lost one. The won status is the one the sweep passes over;
    // `lost` keeps blocking and is the one that gets stamped.
    expect(await seedDisputes(WON_INTENT, [{ status: "won", amount: 8000 }])).toEqual({ seeded: 1 });
    expect(await seedDisputes(LOST_INTENT, [{ status: "lost", amount: 7920 }])).toEqual({ seeded: 1 });
    // NONE_INTENT is deliberately never seeded: a payment with no dispute is an empty
    // list from the provider, which is not the same as a route that cannot be asked.
    for (const intentId of INTENTS) {
      const order = await makeQueuedOrder(intentId, intentId);
      fixtures.push(order.id);
    }
  });

  afterAll(async () => {
    if (fixtures.length) {
      await (prisma as any).orders.deleteMany({ where: { id: { in: fixtures } } });
    }
    stub?.kill();
    // The pool this file opened does not outlive it. Jest resets the module registry between
    // files, so every integration spec builds its own client; one that never disconnects leaves
    // connections behind for the rest of the run, and the next file's first query is where that
    // shows up - as a timeout in a file that did nothing wrong.
    await prisma.$disconnect();
  });

  it("stamps a lost dispute, passes over a won one, and treats no dispute as an ask that found nothing", async () => {
    const { result } = await runSweep();

    // Every ask reached the provider: the route answers an empty list for a payment
    // with no dispute, so nothing on the page is unreadable.
    expect(result.failed).toBe(0);
    expect(result.asked).toBeGreaterThanOrEqual(3);
    // One payment whose disputes are all won, one whose dispute is lost, one with none.
    expect(result.won).toBeGreaterThanOrEqual(1);
    expect(result.stamped).toBeGreaterThanOrEqual(1);

    // The repair pass is inert on these fixtures, and that is the fact this spec was not recording. NOT for
    // want of reaching it: they are stamped and they name a dispute, so `repairCrashedLossFigures` reads them
    // into its page - and then declines each one where the record is missing, at the arm whose condition is
    // `records.some((record) => !record || String(record.state ?? "") !== "lost")` and which continues on a
    // match, because `chargeback_disputes` carries no row for the id they name and a debit written on a guess
    // is the fault that pass exists to undo. The skip branch takes them; the pass is unsatisfied, not
    // unreached. Pinned at zero, the day a fixture gains that record the pass can write a real ledger debit
    // through the job's own `syncLedger`, against a database this file cleans only its own orders from. It
    // also says what this spec proves: the stamped-and-won paths, not the repair. It is loud rather than
    // preventive, and it must not read as though it prevented anything: the assertion runs after the sweep,
    // so on that day the debit is written first and this case reds second.
    expect(result.repaired).toBe(0);
    expect(result.flagged).toBe(0);
    expect(result.cleared).toBe(0);

    const read = (id: string) => (prisma as any).orders.findUnique({ where: { id } });

    const lost = await read(fixtures[1]);
    expect(lost.needsReconciliationAt).toBeTruthy();
    expect(lost.reconciliationKind).toBe("dispute");
    // The stamp carries the handler's own marker, which says no loss is recorded on
    // this payment: the hand-payout guard reads the figure, so it is cleared with it.
    expect(lost.chargebackLostAt ?? null).toBeNull();
    stampedOrderId = lost.id;

    const won = await read(fixtures[0]);
    expect(won.needsReconciliationAt ?? null).toBeNull();

    const none = await read(fixtures[2]);
    expect(none.needsReconciliationAt ?? null).toBeNull();

    // The request the sweep built, as the stand-in saw it.
    const calls = (await (await fetch(`${BASE}/__calls`)).json()) as { calls: Array<Record<string, any>> };
    const reads = calls.calls.filter((call) => call.path === "/v1/disputes");
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(reads[0].query).toHaveProperty("payment_intent");
    expect(reads[0].query).toHaveProperty("limit");
    expect(reads.every((call) => call.status === 200)).toBe(true);
    console.log("MIZAN_SWEEP_COUNTS " + JSON.stringify(result));
  });

  it("does not stamp the same payment once the provider reports its dispute as won", async () => {
    // The order the first case stamped, back in the queue with no stamp on it, so the
    // only thing that changed between the two runs is the provider's answer.
    expect(stampedOrderId).toBeTruthy();
    await (prisma as any).orders.update({
      where: { id: stampedOrderId },
      data: { needsReconciliationAt: null, reconciliationReason: null, reconciliationKind: null, sweepAttemptedAt: null },
    });
    expect(await seedDisputes(LOST_INTENT, [{ status: "won", amount: 7920 }])).toEqual({ seeded: 1 });

    const { result } = await runSweep();

    expect(result.failed).toBe(0);
    // Two payments read as won now: this one and the first case's won intent.
    expect(result.won).toBeGreaterThanOrEqual(2);

    // The repair pass is inert on these fixtures, and that is the fact this spec was not recording. NOT for
    // want of reaching it: they are stamped and they name a dispute, so `repairCrashedLossFigures` reads them
    // into its page - and then declines each one where the record is missing, at the arm whose condition is
    // `records.some((record) => !record || String(record.state ?? "") !== "lost")` and which continues on a
    // match, because `chargeback_disputes` carries no row for the id they name and a debit written on a guess
    // is the fault that pass exists to undo. The skip branch takes them; the pass is unsatisfied, not
    // unreached. Pinned at zero, the day a fixture gains that record the pass can write a real ledger debit
    // through the job's own `syncLedger`, against a database this file cleans only its own orders from. It
    // also says what this spec proves: the stamped-and-won paths, not the repair. It is loud rather than
    // preventive, and it must not read as though it prevented anything: the assertion runs after the sweep,
    // so on that day the debit is written first and this case reds second.
    expect(result.repaired).toBe(0);
    expect(result.flagged).toBe(0);
    expect(result.cleared).toBe(0);
    // Nothing new is stamped, and the order stamped a moment ago carries no stamp after
    // the run: the outcome follows the status, not the route answering.
    const after = await (prisma as any).orders.findUnique({ where: { id: stampedOrderId } });
    expect(after.needsReconciliationAt ?? null).toBeNull();
    console.log("MIZAN_SWEEP_WON_COUNTS " + JSON.stringify(result));
  });
});
