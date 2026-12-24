// The drift detector's own table: it finds what it says it finds, and it is quiet
// when the log and the columns agree.
//
// Cut 1 argues its safety from this check: the columns are the projection of the
// log, and the fold is trusted because this compares it against the columns every
// night. That argument is only as good as this function, and until now nothing
// drove it. A detector that returned `findings: []` for everything would have
// shipped green, and the whole projection would have been unchecked while the
// dashboard said it was clean.
//
// It is driven against a double, not a database: the check reads two models and
// does arithmetic, and the schedule's own comment says a test that wants to drive
// it must not start a scheduler to do so. So the double is the two reads, and the
// scheduler is not imported at all.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findProjectionDrift, summariseReplayFindings, type ProjectionDrift } from "../../apps/order-service/src/utils/order-events-replay";

type Row = Record<string, any>;

const db = (orders: Row[], events: Row[]) => ({
  orders: { findMany: async () => orders },
  order_events: { findMany: async () => events },
});

const event = (orderId: string, seq: number, kind: string, data: Row | null = null): Row => ({
  id: `${orderId}-${seq}`,
  orderId,
  seq,
  at: new Date("2026-12-01T10:00:00.000Z"),
  kind,
  actorType: "system",
  data,
});

const ORDER = "64b7f0f0f0f0f0f0f0f0f0f0";
// Two rows the replay reads and cannot fold: nothing in their log, so nothing to compare.
const ROW_WITHOUT_LOG = "64b7f0f0f0f0f0f0f0f0f0f1";
const OTHER_ROW_WITHOUT_LOG = "64b7f0f0f0f0f0f0f0f0f0f2";

// Three facts that agree with the columns: placed, paid, shipped.
const PAID_AND_SHIPPED = [
  event(ORDER, 1, "order_placed"),
  event(ORDER, 2, "payment_settled"),
  event(ORDER, 3, "shipped"),
];

// A product row carries the session id the checkout minted for it, and the checkout mints one in a
// single place (`crypto.randomUUID()` in the place-order path), so it is a bare UUID. The replay
// decides what is a fixture by inclusion on exactly that, so a row built without one is a row this
// product could not have written - which is why every fixture here sets a sessionId and this default
// exists.
const PRODUCT_SESSION = "7b0c9f2e-1a4d-4c3b-9f6e-2d5a8c1b0e3f";

const row = (over: Row = {}): Row => ({
  id: ORDER,
  sessionId: PRODUCT_SESSION,
  status: "Paid",
  deliveryStatus: "Shipped",
  stateVersion: 3,
  lastEventAt: new Date("2026-12-01T10:00:00.000Z"),
  ...over,
});

// The one historical shape the check tolerates, and the two sides of it.
//
// A cancellation used to write "Cancelled" into the delivery column, so every row cancelled
// before the fold stopped doing that holds a column its log does not agree with. Those rows
// are never rewritten, which is why the allowance is permanent rather than a migration shim.
//
// It is anchored on the fold's own fact and not on a date, and the second case below is why
// that is enough: a column reading "Cancelled" on a row whose log carries no cancellation is
// still a finding, so the allowance cannot be read as "cancelled rows are exempt". There was a
// date here once, and it was wrong the hour it was written - see the writer case at the foot of
// this file, which is where the fact that used to be a constant now lives.
describe("a cancelled row whose delivery column still says Cancelled", () => {
  const cancelledLog = (at: string) => [
    event(ORDER, 1, "order_placed"),
    event(ORDER, 2, "shipped"),
    { ...event(ORDER, 3, "cancelled"), at: new Date(at) },
  ];

  it("is silent whenever the log ends the order and the column carries the word, at any date", async () => {
    // Two dates, one long before and one long after the cutoff this check used to carry. Both
    // are the same fact about the row - the log ends it, the column says so - so neither is a
    // disagreement, and a date is not what scopes the allowance.
    for (const at of ["2026-11-01T10:00:00.000Z", "2026-12-20T10:00:00.000Z"]) {
      const result = await findProjectionDrift(
        db([row({ status: "Cancelled", deliveryStatus: "Cancelled", stateVersion: 3 })], cancelledLog(at)),
      );
      expect(result.findings).toEqual([]);
    }
  });

  it("is a finding when the column says Cancelled and the log carries no cancellation", async () => {
    // The disagreement the check exists for: the column asserts an ending the log does not
    // record. This is what keeps the tolerance from being "cancelled rows are exempt".
    const result = await findProjectionDrift(
      db(
        [row({ status: "Paid", deliveryStatus: "Cancelled", stateVersion: 3 })],
        [event(ORDER, 1, "order_placed"), event(ORDER, 2, "payment_settled"), event(ORDER, 3, "shipped")],
      ),
    );
    expect(result.findings.map((f: any) => f.kind)).toContain("deliveryStatus");
  });

  it("is a finding when a cancelled row's column says anything but that word", async () => {
    // The allowance names one value. A cancelled row whose delivery column reads "Delivered"
    // is a column the fold does not produce, and widening the tolerance to "any cancelled row"
    // would hide it - which is why this case exists rather than only the no-cancellation one.
    const result = await findProjectionDrift(
      db([row({ status: "Cancelled", deliveryStatus: "Delivered", stateVersion: 3 })], cancelledLog("2026-11-01T10:00:00.000Z")),
    );
    expect(result.findings.map((f: any) => f.kind)).toEqual(["deliveryStatus"]);
  });

  it("is a finding for any other disagreement, whatever the date", async () => {
    // The bound is the shape, not the age: a status column that disagrees on a cancelled
    // row is still reported, so the allowance cannot be read as "cancelled rows are exempt".
    const result = await findProjectionDrift(
      db([row({ status: "Paid", deliveryStatus: "Cancelled", stateVersion: 3 })], cancelledLog("2026-11-01T10:00:00.000Z")),
    );
    expect(result.findings.map((f: any) => f.kind)).toEqual(["status"]);
  });
});

describe("the replay check", () => {
  it("is silent when the columns say what the log says", async () => {
    const result = await findProjectionDrift(db([row()], PAID_AND_SHIPPED));
    expect(result.orders).toBe(1);
    expect(result.compared).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it("names the column that drifted, and what the log says instead", async () => {
    const result = await findProjectionDrift(
      db([row({ deliveryStatus: "Packed" })], PAID_AND_SHIPPED)
    );
    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0];
    expect(finding.kind).toBe("deliveryStatus");
    expect(finding.orderId).toBe(ORDER);
    expect(finding.column).toBe("Packed");
    expect(finding.derived).toBe("Shipped");
    expect(finding.detail).toBe('orders.deliveryStatus is "Packed" and the log says "Shipped"');
    // The newest fact is carried with the finding, so whoever reads it knows which
    // event the columns disagree with.
    expect(finding.lastEvent).toEqual({
      seq: 3,
      kind: "shipped",
      at: "2026-12-01T10:00:00.000Z",
      actorType: "system",
    });
  });

  it("names a status that drifted as its own finding, not as a delivery one", async () => {
    const result = await findProjectionDrift(db([row({ status: "pending_payment" })], PAID_AND_SHIPPED));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe("status");
    expect(result.findings[0].column).toBe("pending_payment");
    expect(result.findings[0].derived).toBe("Paid");
  });

  it("finds a hole in the log, because a fold over a hole answers confidently and wrongly", async () => {
    const holed = [event(ORDER, 1, "order_placed"), event(ORDER, 3, "shipped")];
    const result = await findProjectionDrift(
      db([row({ status: "pending_payment", deliveryStatus: "Shipped", stateVersion: 3 })], holed)
    );
    const gap = result.findings.find((finding) => finding.kind === "seq-gap");
    expect(gap).toBeDefined();
    expect(gap!.detail).toBe("seq 1 is followed by 3; the log has a hole");
    expect(gap!.column).toBeNull();
  });

  it("finds an event past the version the row reports", async () => {
    const result = await findProjectionDrift(db([row({ stateVersion: 2 })], PAID_AND_SHIPPED));
    const past = result.findings.find((finding) => finding.kind === "seq-past-version");
    expect(past).toBeDefined();
    expect(past!.column).toBe("2");
    expect(past!.derived).toBe("3");
  });

  it("does not call an order written before the chain existed a disagreement", async () => {
    // No events and stateVersion 0 is the honest way for a pre-chain row to say it
    // has no log. Counting it as drift would make the first night's report useless.
    const result = await findProjectionDrift(
      db([row({ status: "Cancelled", deliveryStatus: "Cancelled", stateVersion: 0 })], [])
    );
    expect(result.compared).toBe(0);
    expect(result.findings).toEqual([]);
  });

  it("finds a version with no events behind it", async () => {
    const result = await findProjectionDrift(db([row({ stateVersion: 4 })], []));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe("events-without-version");
    expect(result.findings[0].column).toBe("4");
  });

  // The third answer, and the reason the check asks the fold what it decided.
  //
  // A column that carries a value while no event in the log has ever named the field is not
  // two accounts disagreeing - it is one account and one column, and the log is silent. Read
  // as a contradiction, as this check read it until row 2176, it reports "the log says null"
  // about a log that says nothing, and every row written before the chain existed becomes a
  // defect in the fold.
  it("calls a column the log never named log-silent, not a contradiction", async () => {
    const result = await findProjectionDrift(
      db(
        [row({ status: "Paid", deliveryStatus: "Delivered" })],
        [event(ORDER, 1, "packed"), event(ORDER, 2, "shipped"), event(ORDER, 3, "delivered")],
      ),
    );

    expect(result.findings).toHaveLength(1);
    const finding = result.findings[0];
    expect(finding.kind).toBe("log-silent");
    expect(finding.column).toBe("Paid");
    expect(finding.derived).toBeNull();
    expect(finding.detail).toBe(
      'orders.status is "Paid" and no event in this order\'s log has ever named its status',
    );
    // The newest fact still travels with it: the reader has to know where the log stops.
    expect(finding.lastEvent).toEqual({
      seq: 3,
      kind: "delivered",
      at: "2026-12-01T10:00:00.000Z",
      actorType: "system",
    });
  });

  it("tells a silence from a contradiction on the same row", async () => {
    // The status column has a value no event has ever named; the delivery column has a value
    // the log contradicts. One row, two different findings.
    const result = await findProjectionDrift(
      db(
        [row({ status: "Paid", deliveryStatus: "Packed" })],
        [event(ORDER, 1, "packed"), event(ORDER, 2, "shipped"), event(ORDER, 3, "delivered")],
      ),
    );

    expect(result.findings.map((finding) => finding.kind)).toEqual(["log-silent", "deliveryStatus"]);
  });

  it("keeps a log that names the field a contradiction, however far back the fact is", async () => {
    // payment_settled at seq 2 is what makes the status a thing the log says. A column that
    // then reads "pending_payment" is the fold's own answer disagreeing with the write, not a
    // silence, and it stays the kind it always was.
    const result = await findProjectionDrift(
      db(
        [row({ status: "pending_payment", deliveryStatus: "Shipped" })],
        [event(ORDER, 1, "order_placed"), event(ORDER, 2, "payment_settled"), event(ORDER, 3, "shipped")],
      ),
    );

    expect(result.findings.map((finding) => finding.kind)).toEqual(["status"]);
  });
  it("keeps the cancellation writer out of the delivery column, which is what the tolerance rests on", () => {
    // The tolerance is only correct while no writer puts that word in that column, and a case on
    // the fold cannot say that: putting the write back reds named fold cases, so a red in their
    // company reports the fold's shape rather than the writer's. This one names the writer and reds alone if any order-service source puts that
    // value in the column - by property, by assignment, or by bracket assignment.
    //
    // It replaces a date that was here. A cutoff said "no writer does this after 14:40Z" while
    // the running writer still did, so every order cancelled between that minute and the deploy
    // would have been reported as drift. The fact belongs on the writer, where it can fail.
    //
    // What it does NOT cover, measured rather than assumed: putting the historical write back
    // where it actually lived - `deliveryStatus: CANCELLED` in the fold's cancelled arm in
    // packages/utils/order-state.ts - leaves this file 0 of 15 for this case: it stays green,
    // because the fold is not order-service source and does not write the column. That
    // regression reds named fold cases instead, so it is caught, just not here. If the
    // fold is ever given a path to this column, this scan needs packages/ in its root.
    // Each branch states one fact, and together they cover the ways this column can be written:
    //
    //   - a PROPERTY is written with a colon and needs no receiver: `{ deliveryStatus: "Cancelled" }`
    //     in an object literal, or `deliveryStatus: CANCELLED` in a data clause;
    //   - an ASSIGNMENT needs a receiver: `x.deliveryStatus = "Cancelled"` or
    //     `x["deliveryStatus"] = "Cancelled"`, in either literal.
    //
    // The colon branch takes the colon only. It used to take `=` as well, and that made it match
    // `const deliveryStatus = "Cancelled"` - a local, not a column write - while making the dot
    // branch dead, since a pattern that already matched `x.deliveryStatus = ...` without a
    // receiver made the receiver-requiring branch a strict subset of it. Splitting the two forms
    // is what removes the false red without losing a real one.
    //
    // The first version matched only the property form, so both assignment forms went straight
    // through it - measured, not reasoned: each of them alone left this file 15 of 15.
    //
    // What it cannot catch, said plainly so the case's name is not read as more: a value that
    // arrives through a variable - `deliveryStatus: word` - is not matched by any pattern here,
    // because the word is only decided at runtime. The property form is the shape this codebase
    // writes through Prisma, so the three alternatives cover the realistic regression; the
    // variable case is the honest edge of a source scan, not a gap that a wider pattern closes.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.ts$/.test(entry.name) && /(?:deliveryStatus\s*:\s*(?:"Cancelled"|CANCELLED)(?![\w])|\.deliveryStatus\s*=\s*(?:"Cancelled"|CANCELLED)(?![\w])|\[\s*["']deliveryStatus["']\s*\]\s*=\s*(?:"Cancelled"|CANCELLED)(?![\w]))/.test(readFileSync(full, "utf8"))) {
          offenders.push(full);
        }
      }
    };
    walk("apps/order-service/src");
    expect(offenders).toEqual([]);
  });
});

// The committed refund figure, which this check never read.
//
// `refundedMinor` appeared in this file only as a field of the cached snapshot compared
// against the fold, so the COLUMN was unread: a writer that moved it without an event, or an
// event whose fold disagreed with the column, went unreported by the nightly that exists to
// catch exactly that. Every screen that prices a refund reads the column, and the refund paths
// refuse or pay on it, so it belongs in the same comparison as the two state columns.
// A log that names the committed figure: placed, paid, shipped, and a refund settled for
// `amountMinor`. Module scope because the summary cases drive the same log.
const settledLog = (amountMinor: number) => [
  event(ORDER, 1, "order_placed"),
  event(ORDER, 2, "payment_settled"),
  event(ORDER, 3, "shipped"),
  event(ORDER, 4, "refund_settled", { amountMinor }),
];

describe("the settled refund figure", () => {

  it("reports a column that disagrees with the log", async () => {
    const result = await findProjectionDrift(
      db([row({ refundSettledMinor: 25000, stateVersion: 4 })], settledLog(20000)),
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      orderId: ORDER,
      kind: "refundSettledMinor",
      column: "25000",
      derived: "20000",
    });
  });

  it("is quiet when the column is the fold's own figure", async () => {
    const result = await findProjectionDrift(
      db([row({ refundSettledMinor: 20000, stateVersion: 4 })], settledLog(20000)),
    );
    expect(result.findings).toEqual([]);
  });

  it("says nothing about a reservation on a row that settled nothing", async () => {
    // The shape ORD-9301985 has: a buyer cancelled a paid cash order, so the cancel path wrote
    // the whole total into `orders.refundedMinor` as a COMMITMENT (orders.ts:7718-7760, with
    // `refundOwedMinor` carrying the debt), the log carries only the cancellation, and no money
    // moved. Comparing that column against the fold reported the reservation model as drift;
    // the settled column is absent, both sides are 0, and there is nothing to report.
    const result = await findProjectionDrift(
      db(
        // The columns agree with the log so the only question under test is the refund pair:
        // a cancelled order's status and delivery columns are the fold's own words.
        [row({ status: "Cancelled", deliveryStatus: "Ordered", refundedMinor: 50000, stateVersion: 2 })],
        [event(ORDER, 1, "order_placed"), event(ORDER, 2, "cancelled")],
      ),
    );
    expect(result.findings).toEqual([]);
  });

  it("reports a settled figure above what the log says settled", async () => {
    // The other direction, so the pair is not one-sided: money recorded as settled that the log
    // never added up.
    const result = await findProjectionDrift(
      db([row({ refundSettledMinor: 40000, stateVersion: 4 })], settledLog(15000)),
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: "refundSettledMinor", column: "40000", derived: "15000" });
  });

  it("tells a pending refund the marker never counted from money the log never recorded", async () => {
    // The distinction this change has to leave behind, in one place. Left: the row a decision on a
    // provider refund leaves - the provider accepted it and has not paid it out, so no settled
    // marker and no `refund_settled` event, and nothing for the replay to report. Right: a marker
    // that says money settled over a log that never named it, which is a real gap and still reports.
    // Without the left arm, every pending decision reads as a log-silent row forever.
    const pending = await findProjectionDrift(db([row({ stateVersion: 3 })], PAID_AND_SHIPPED));
    // `compared` first, because the absence below is only a test if the run looked at the row: a
    // detector that skipped every order reports no findings for the pending row and for the never-
    // logged one - the never-logged arm below is what catches that run - but a detector that
    // compared another row and skipped this one leaves both of them satisfied, and this count is
    // what refuses it.
    expect(pending.compared).toBe(1);
    expect(pending.findings).toHaveLength(0);

    const neverLogged = await findProjectionDrift(
      db([row({ refundSettledMinor: 25000, stateVersion: 3 })], PAID_AND_SHIPPED),
    );
    expect(neverLogged.findings).toHaveLength(1);
    expect(neverLogged.findings[0]).toMatchObject({ orderId: ORDER, kind: "log-silent", column: "25000" });
  });

  it("reports a row whose column was never written and whose log named the money", async () => {
    // The shape this check exists for: the log says money went back and the column says
    // nothing. Nothing pinned it, so a guard on the null column would have left every case
    // green while the one arm that catches the drift this cut was written for went dark.
    const result = await findProjectionDrift(db([row({ stateVersion: 4 })], settledLog(25000)));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ orderId: ORDER, kind: "refundSettledMinor", column: null, derived: "25000" });
    // The row holds null, not 0. A detail saying "refundedMinor is 0" sends an operator to
    // look for a zero that is not there, on the line whose job is to be believed.
    expect(result.findings[0].detail).toMatch(/is not written on this order/);
    expect(result.findings[0].detail).not.toMatch(/refundedMinor is 0/);
  });

  it("reports a figure the log decided and the projection never wrote", async () => {
    // The mirror of log-silent: the log names the figure (here 0) and the column was never
    // written, so the two sides agree numerically and only the missing write is left to see.
    const result = await findProjectionDrift(db([row({ stateVersion: 4 })], settledLog(0)));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ orderId: ORDER, kind: "refundSettledMinor", column: null, derived: "0" });
    expect(result.findings[0].detail).toMatch(/never wrote the field the log decided/);
  });

  it("calls a figure on a row whose log never named it silent rather than contradictory", async () => {
    // The same rule the state columns use: a column the log has never spoken about is a
    // write that recorded no event, which is its own finding and not a contradiction of a
    // log that said nothing.
    const result = await findProjectionDrift(
      db([row({ refundSettledMinor: 25000, stateVersion: 3 })], PAID_AND_SHIPPED),
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ orderId: ORDER, kind: "log-silent", column: "25000", derived: null });
    expect(result.findings[0].detail).toMatch(/refundSettledMinor/);
  });
});

// The nightly's one line, driven without starting a scheduler.
//
// A `refundedMinor` finding used to fall through both named kinds into "structural", which in
// this file means a hole in `seq` or a `seq` past `stateVersion` - so one drifted refund figure
// told an operator to repair a log that was fine. The rule moved into the util so this can be
// driven: the job file starts a scheduler on import and the drift spec does not import it.
describe("the nightly summary", () => {
  it("counts a settled-refund finding as a contradiction, not as structural", async () => {
    const replay = await findProjectionDrift(
      db([row({ refundSettledMinor: 25000, stateVersion: 4 })], settledLog(20000)),
    );
    const { contradicting, silent, structural, summary } = summariseReplayFindings(replay);
    expect(contradicting).toBe(1);
    expect(silent).toBe(0);
    expect(structural).toBe(0);
    expect(summary).toMatch(/1 where the log contradicts the row/);
    expect(summary).not.toMatch(/1 structural/);
  });

  it("still counts a log with no event behind it as structural", async () => {
    // The bucket has to keep meaning what it means: a hole in the log, not a drifted column.
    const findings = [{ orderId: ORDER, kind: "seq-gap" as const, column: null, derived: null, detail: "hole", lastEvent: null }];
    // `heals: 0` because this case is about the buckets, not about repairs: a replay object that
    // omits the field is not a replay object at all, and the type-check job says so.
    // `excludedFixtures: 0` because this case is about the buckets and not about the filter:
    // a replay object that omits a required field is not a replay object at all, and jest
    // transpiles without saying so - the type-check job is what refuses it.
    const { contradicting, structural, summary } = summariseReplayFindings({
      orders: 1,
      compared: 1,
      findings,
      heals: 0,
      excludedFixtures: 0,
    });
    expect(contradicting).toBe(0);
    expect(structural).toBe(1);
    expect(summary).toMatch(/1 structural/);
  });

  // The line has to say how much of the table it looked at. A finding count on its own is not
  // that: on the landing database the nightly named 97 findings over 60 compared orders and
  // said nothing about the other 136, so a line reading "97 order(s) do not match their log"
  // could be read as the state of all 196 rows. Three rows here, one compared and two with no
  // log at all, is the same shape in miniature.
  it("says how much of the table it compared, and how much it could not", async () => {
    const result = await findProjectionDrift(
      db(
        [
          row({ status: "Cancelled", stateVersion: 3 }),
          row({ id: ROW_WITHOUT_LOG, status: "Paid", deliveryStatus: null, stateVersion: 0 }),
          row({ id: OTHER_ROW_WITHOUT_LOG, status: "Paid", deliveryStatus: null, stateVersion: 0 }),
        ],
        PAID_AND_SHIPPED,
      ),
    );
    expect(result.orders).toBe(3);
    expect(result.compared).toBe(1);
    const { summary } = summariseReplayFindings(result);
    expect(summary).toMatch(/1 finding\(s\) across 1 order\(s\)/);
    expect(summary).toMatch(/1 of 3 order\(s\) compared/);
    expect(summary).toMatch(/2 carry no events/);
  });

  // The two numbers in front of the sentence are different numbers, and the case above cannot
  // tell them apart: one finding on one row is "1 across 1" either way. One row carrying two
  // findings is where counting the findings and counting the rows diverge, so this is the case
  // that pins the second count - replace the set with `findings.length` and it reads
  // "2 finding(s) across 2 order(s)" about a single order.
  it("counts the rows a finding touches, not the findings", async () => {
    const result = await findProjectionDrift(
      db(
        [row({ status: "Paid", deliveryStatus: "Packed" })],
        [event(ORDER, 1, "packed"), event(ORDER, 2, "shipped"), event(ORDER, 3, "delivered")],
      ),
    );
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((finding) => finding.kind)).toEqual(["log-silent", "deliveryStatus"]);
    const { summary } = summariseReplayFindings(result);
    expect(summary).toMatch(/2 finding\(s\) across 1 order\(s\)/);
  });

  // The counts are not something a caller has to remember: the argument is the replay, so a
  // findings array on its own does not type-check. The suite cannot see that - jest transpiles
  // each spec with diagnostics off - so the pin is the directive below, which
  // `scripts/typecheck-specs.js` compiles: while the signature takes the replay the error is
  // real and suppressed, and the day it is widened back to the findings the directive is unused
  // and TS2578 reds the type-check instead of the omission coming back quietly.
  it("cannot be called with the findings alone", () => {
    const findings: ProjectionDrift[] = [];
    // @ts-expect-error a findings array is not a replay: the counts cannot be left out
    const call = () => summariseReplayFindings(findings, 10);
    expect(call).toThrow(TypeError);
  });
});

// A fixture is not the product's row. The landing database carries orders this lane built and
// drove, marked in the sessionId, and a replay that counted them would report drift about an
// experiment - and its baseline would move every time another lane ran. The exclusion has to be
// visible (the count travels on the result) and escapable (an explicit order id is replayed), or
// it is a filter nobody can audit.
describe("fixture-marked rows", () => {
  const FIXTURE = "64b7f0f0f0f0f0f0f0f0f0f3";

  it("leaves a fixture out of the comparison and says how many it left out", async () => {
    const result = await findProjectionDrift(
      db(
        [
          row({ status: "Paid", deliveryStatus: "Shipped" }),
          row({ id: FIXTURE, sessionId: "mizan-1747-a", status: "Paid", deliveryStatus: "Ordered" }),
        ],
        [
          event(ORDER, 1, "order_placed"),
          event(ORDER, 2, "payment_settled"),
          event(ORDER, 3, "shipped"),
          event(FIXTURE, 1, "order_placed"),
        ],
      ),
    );
    expect(result.orders).toBe(1);
    expect(result.excludedFixtures).toBe(1);
    expect(result.findings.map((finding) => finding.orderId)).not.toContain(FIXTURE);
    const { summary } = summariseReplayFindings(result);
    expect(summary).toMatch(/1 order\(s\) not compared: their session id is not a bare UUID/);
    // The copy states the test and nothing beyond it. "Minted" was the over-claim this replaced:
    // the predicate is a whole-string bare-UUID match, so a row written by a path that does not
    // mint a UUID is indistinguishable from a fixture to it, and the sentence was choosing which
    // one the row was on evidence that cannot separate them.
    expect(summary).not.toMatch(/minted/);
  });

  it("leaves out a fixture written under another lane's convention, which the prefix list missed", async () => {
    // The marker this replaced caught `mizan-` and nothing else. The landing database held 100 rows
    // shaped `sess-<label>-<epoch>`, 10 `sess-mizan-`, and a few with none - all fixtures, all
    // compared as product rows. A prefix list goes stale the first time a lane invents a new one,
    // which is why the rule is now an inclusion on what the checkout actually mints.
    const otherLane = "64b7f0f0f0f0f0f0f0f0f0f4";
    const result = await findProjectionDrift(
      db(
        [
          row({ status: "Paid", deliveryStatus: "Shipped" }),
          row({ id: otherLane, sessionId: "sess-money3-1797063799073", status: "Paid", deliveryStatus: "Ordered" }),
        ],
        [event(ORDER, 1, "order_placed"), event(ORDER, 2, "payment_settled"), event(ORDER, 3, "shipped")],
      ),
    );

    expect(result.findings.map((finding) => finding.orderId)).not.toContain(otherLane);
    expect(result.excludedFixtures).toBe(1);
    expect(summariseReplayFindings(result).summary).toMatch(/1 order\(s\) not compared/);
  });

  it("leaves out a row with no session id at all, because the checkout writes one on every order", async () => {
    // `sessionId` is written with the row in the place-order path, so a row without one was not
    // written by it. The landing census had one such row, and under the old marker it counted as
    // the product's.
    const noSession = "64b7f0f0f0f0f0f0f0f0f0f5";
    const result = await findProjectionDrift(
      db(
        [
          row({ status: "Paid", deliveryStatus: "Shipped" }),
          row({ id: noSession, sessionId: undefined, status: "Paid", deliveryStatus: "Ordered" }),
        ],
        [event(ORDER, 1, "order_placed"), event(ORDER, 2, "payment_settled"), event(ORDER, 3, "shipped")],
      ),
    );

    expect(result.findings.map((finding) => finding.orderId)).not.toContain(noSession);
    expect(result.excludedFixtures).toBe(1);
  });

  it("replays a fixture when a caller names it, because an ask about a row is an ask about that row", async () => {
    const result = await findProjectionDrift(
      db(
        [row({ id: FIXTURE, sessionId: "mizan-1747-a", status: "Paid", deliveryStatus: "Ordered" })],
        [event(FIXTURE, 1, "order_placed")],
      ),
      { orderId: FIXTURE },
    );
    expect(result.orders).toBe(1);
    expect(result.excludedFixtures).toBe(0);
    // Compared, not skipped: the row's column says Paid and its log holds only the placement, so
    // the replay has something to say about it - which is the point of the escape.
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.findings.every((finding) => finding.orderId === FIXTURE)).toBe(true);
  });

  it("counts the excluded rows over the table when the read was bounded, so the sentence is about the set it names", async () => {
    // `take: limit` makes the page the population, so the page's own subtraction is a fact about the
    // first N rows while the line reports it as a fact about the set. Two fixture rows in a page of
    // two is "2 left out" over a page and "7 left out" over the table, and the old code printed the
    // first as though it were the second.
    const fixtureA = "64b7f0f0f0f0f0f0f0f0f0f6";
    const fixtureB = "64b7f0f0f0f0f0f0f0f0f0f7";
    const page = [
      row({ id: fixtureA, sessionId: "mizan-1", status: "Paid", deliveryStatus: "Ordered" }),
      row({ id: fixtureB, sessionId: "sess-money3-1", status: "Paid", deliveryStatus: "Ordered" }),
    ];
    const counted = jest.fn(async () => 7);
    const result = await findProjectionDrift(
      { orders: { findMany: async () => page, count: counted }, order_events: { findMany: async () => [] } },
      { limit: 2 },
    );

    expect(counted).toHaveBeenCalledTimes(1);
    expect(result.excludedFixtures).toBe(7);
    expect(result.excludedOver).toBe("table");
    // No window in the sentence: this number is about the set.
    expect(summariseReplayFindings(result).summary).toMatch(/7 order\(s\) not compared/);
    expect(summariseReplayFindings(result).summary).not.toMatch(/of the first/);
  });

  it("names the window when the table count cannot be taken, because the page's count is still true", async () => {
    const fixtureA = "64b7f0f0f0f0f0f0f0f0f0f8";
    const page = [row({ id: fixtureA, sessionId: "mizan-1", status: "Paid", deliveryStatus: "Ordered" })];
    const result = await findProjectionDrift(
      {
        orders: {
          findMany: async () => page,
          count: async () => {
            throw new Error("count unavailable");
          },
        },
        order_events: { findMany: async () => [] },
      },
      { limit: 1 },
    );

    expect(result.excludedFixtures).toBe(1);
    expect(result.excludedOver).toBe("page");
    // A count over one row, said to be a count over the first one read: honest either way, and the
    // alternative would be printing a number the run did not get.
    expect(summariseReplayFindings(result).summary).toMatch(/1 of the first 1 read order\(s\) not compared/);
  });

  it("says nothing about fixtures when the set holds none", async () => {
    const result = await findProjectionDrift(
      db([row({ status: "Paid", deliveryStatus: "Shipped" })], [event(ORDER, 1, "order_placed"), event(ORDER, 2, "payment_settled"), event(ORDER, 3, "shipped")]),
    );
    expect(result.excludedFixtures).toBe(0);
    expect(summariseReplayFindings(result).summary).not.toMatch(/fixture-marked/);
  });
});
