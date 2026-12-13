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
import { findProjectionDrift } from "../../apps/order-service/src/utils/order-events-replay";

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

// Three facts that agree with the columns: placed, paid, shipped.
const PAID_AND_SHIPPED = [
  event(ORDER, 1, "order_placed"),
  event(ORDER, 2, "payment_settled"),
  event(ORDER, 3, "shipped"),
];

const row = (over: Row = {}): Row => ({
  id: ORDER,
  status: "Paid",
  deliveryStatus: "Shipped",
  stateVersion: 3,
  lastEventAt: new Date("2026-12-01T10:00:00.000Z"),
  ...over,
});

// The one historical shape the check tolerates, and the two sides of its bound.
//
// A cancellation used to write "Cancelled" into the delivery column, so every row cancelled
// before the fold stopped doing that holds a column its log does not agree with. Those rows
// are never rewritten, which is why the allowance is permanent rather than a migration shim -
// and why the second case below matters more than the first: without it the allowance would
// be unbounded in disguise, and a writer that regressed after the cutoff would go unreported.
describe("a cancelled row whose delivery column still says Cancelled", () => {
  const cancelledLog = (at: string) => [
    event(ORDER, 1, "order_placed"),
    event(ORDER, 2, "shipped"),
    { ...event(ORDER, 3, "cancelled"), at: new Date(at) },
  ];

  it("is silent when the cancellation is older than the cutoff", async () => {
    const result = await findProjectionDrift(
      db([row({ status: "Cancelled", deliveryStatus: "Cancelled", stateVersion: 3 })], cancelledLog("2026-11-01T10:00:00.000Z")),
    );
    expect(result.findings).toEqual([]);
  });

  it("is a finding when the cancellation is newer than the cutoff", async () => {
    const result = await findProjectionDrift(
      db([row({ status: "Cancelled", deliveryStatus: "Cancelled", stateVersion: 3 })], cancelledLog("2026-12-20T10:00:00.000Z")),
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
});
