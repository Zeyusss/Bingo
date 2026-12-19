// A buyer with an open case can add a fact to it, and cannot use that to get a second case.
//
// The route that opens a case answers 409 to a second request on an order that already has
// one, and that refusal is right: the refund cap, the reservation count and the ledger
// attribution all read the case count. What was missing was the other half - a buyer who
// learned something after opening a case had nowhere to put it. This cut appends one entry
// to the case's own log, with no status write and no money field, and refuses on a closed
// case, where a note would be a dead letter.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    order_cases: {
      aggregateRaw: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    help_requests: { create: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { addBuyerCaseNote, createHelpRequest } from "../../apps/order-service/src/controllers/order";
import { CASE_NOTE_CLOSED, CASE_NOTE_WITH_TEAM, caseNoteRefusal } from "../../apps/order-service/src/controllers/order/cases";
import { isCaseNoteRefusedStatus } from "@packages/utils/case-status";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ORDER_ID = "6512f3a1b2c3d4e5f6071829";
const CASE_ID = "6512f3a1b2c3d4e5f6071830";

// The order the buyer owns, and the case id the both-types read answers for it.
const ownOrderWithCase = (status: string) => {
  db.orders.findUnique.mockResolvedValue({ id: ORDER_ID, userId: "buyer-1", isDeleted: false, shopId: "shop-1" });
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockResolvedValue({ id: CASE_ID, orderId: ORDER_ID, status, openedAt: new Date("2026-12-10T09:00:00Z") });
};

const post = async (message: string) => {
  const res = makeRes();
  // Three arguments: the handler answers through res and never calls next.
  await addBuyerCaseNote({ params: { orderId: ORDER_ID }, body: { message }, user: { id: "buyer-1" } } as any, res, jest.fn());
  return res;
};

const note = "The courier said the box was already crushed when he picked it up.";

beforeEach(() => {
  jest.clearAllMocks();
  db.case_events.create.mockResolvedValue({ id: "event-1" });
  db.case_events.findMany.mockResolvedValue([]);
});

describe("a buyer's note on the case they already have", () => {
  it("appends one entry to the case log, buyer-authored", async () => {
    ownOrderWithCase("open");

    const res = await post(note);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(db.case_events.create).toHaveBeenCalledTimes(1);
    const data = db.case_events.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ caseId: CASE_ID, actorType: "buyer", actorId: "buyer-1", kind: "buyer_note", note });
  });

  it("returns the log with the note on it, so the page can show what it just wrote", async () => {
    ownOrderWithCase("awaiting_seller");
    const written = { id: "event-1", caseId: CASE_ID, actorType: "buyer", kind: "buyer_note", note };
    db.case_events.findMany.mockResolvedValue([{ id: "event-0", kind: "opened", actorType: "buyer" }, written]);

    const res = await post(note);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({ events: [{ id: "event-0", kind: "opened", actorType: "buyer" }, written] });
  });

  it("writes no status and no money field, so nothing about the case moves", async () => {
    ownOrderWithCase("decided");

    await post(note);

    // The whole of the write: no fromStatus, no toStatus, no amount, no reason. A note that
    // carried any of them would be a decision wearing a note's kind.
    const data = db.case_events.create.mock.calls[0][0].data;
    expect(data.fromStatus).toBeUndefined();
    expect(data.toStatus).toBeUndefined();
    expect(data.amountMinor).toBeUndefined();
    expect(data.reasonCode).toBeUndefined();
    // And the case row itself is never written.
    expect(db.order_cases.update).not.toHaveBeenCalled();
    expect(db.order_cases.updateMany).not.toHaveBeenCalled();
  });

  // Two states refuse and they mean opposite things, so each arm gets its own case: a closed case
  // is finished and a note there is a dead letter; a case in front of a person is live, and the
  // closed sentence printed on it would tell a buyer their case was over while it was being read.
  it("refuses on a closed case with the closed sentence, and writes nothing", async () => {
    ownOrderWithCase("closed");

    const res = await post(note);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: "error" });
    expect(String(res.json.mock.calls[0][0].message)).toContain("closed");
    expect(String(res.json.mock.calls[0][0].message)).not.toContain("with our team");
    expect(db.case_events.create).not.toHaveBeenCalled();
  });

  it("refuses a case the team is holding with the sentence that state deserves", async () => {
    // `awaiting_admin` is the live state two rows carry and nothing in the tree writes; the buyer's
    // own payload shows it as "with our team". It refuses - a note would land mid-decision - and it
    // must say so rather than borrow the closed words.
    ownOrderWithCase("awaiting_admin");

    const res = await post(note);

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toContain("with our team");
    expect(message).not.toContain("closed");
    expect(db.case_events.create).not.toHaveBeenCalled();
  });

  it("refuses a status this build does not recognise without telling the buyer to reload", async () => {
    // The status is in neither list, so the route cannot describe it and must not borrow either
    // refusal. It used to end "Reload the page and try again", an instruction that cannot change a
    // status this build does not read - the buyer's page gates the note box on the accepting list,
    // so this arm is reached by a page opened before the status moved, or by a client that is not
    // the page. Nothing notifies the shop or an operator here, so the sentence must not promise
    // that it does: it says what did not change and names the contact page, which is the channel
    // the shop actually reads.
    ownOrderWithCase("in_review");

    const res = await post(note);

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).not.toMatch(/reload/i);
    expect(message).toMatch(/nothing was written/);
    expect(message).toMatch(/contact page/);
    expect(message).not.toMatch(/told|notified|informed|let you know/i);
    expect(db.case_events.create).not.toHaveBeenCalled();
  });

  it("refuses a note shorter than the case-open minimum, before any read of the case", async () => {
    ownOrderWithCase("open");

    const res = await post("too short");

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.order_cases.aggregateRaw).not.toHaveBeenCalled();
    expect(db.case_events.create).not.toHaveBeenCalled();
  });
});

describe("the second-case refusal the note must not become a back door to", () => {
  it("still answers 409 to a second help request on an order with an open case", async () => {
    // The ask route: owned order, no eligibility refusal, then an open case on the order.
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      userId: "buyer-1",
      isDeleted: false,
      shopId: "shop-1",
      total: 500,
      paymentMethod: "card",
      status: "delivered",
      deliveredAt: new Date("2026-12-10T09:00:00Z"),
      estimatedDeliveryAt: new Date("2026-12-09T09:00:00Z"),
      createdAt: new Date("2026-12-01T09:00:00Z"),
    });
    db.order_cases.findFirst.mockResolvedValue({ id: CASE_ID, orderId: ORDER_ID, status: "open" });
    db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);

    const res = makeRes();
    await createHelpRequest(
      { params: {}, body: { orderId: ORDER_ID, type: "damaged", message: note }, user: { id: "buyer-1" } } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.help_requests.create).not.toHaveBeenCalled();
  });
});

// The refusing side is a list now, not the complement of the accepting one. These two cases are
// what make a fifth status a failure rather than a sentence nobody chose: one drives a status in
// neither list through the route, the other pins the switch's default.
describe("a status the refusing list does not name", () => {
  it("refuses with a sentence that claims neither of the two known states", async () => {
    ownOrderWithCase("snoozed");

    const res = await post(note);

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toContain("cannot be added to this case right now");
    // Neither claim is known about this row, so neither may be made.
    expect(message).not.toContain("with our team");
    expect(message).not.toContain("This case is closed");
    expect(db.case_events.create).not.toHaveBeenCalled();
  });

  it("gives each refused status its own sentence, and neither borrows the other's", () => {
    // The guard is the door: a status the list does not name cannot reach the switch, so the two
    // sentences cannot swap and a third refused status has to be given one on purpose. A status
    // added to the list without a case in the switch fails `tsc`, which no case here can show.
    expect(isCaseNoteRefusedStatus("closed")).toBe(true);
    expect(isCaseNoteRefusedStatus("awaiting_admin")).toBe(true);
    expect(isCaseNoteRefusedStatus("open")).toBe(false);
    expect(isCaseNoteRefusedStatus("decided")).toBe(false);
    expect(caseNoteRefusal("closed")).toBe(CASE_NOTE_CLOSED);
    expect(caseNoteRefusal("awaiting_admin")).toBe(CASE_NOTE_WITH_TEAM);
    expect(CASE_NOTE_CLOSED).not.toBe(CASE_NOTE_WITH_TEAM);
  });

  it("sends both refusals to the contact page, not to a control the buyer's page cannot draw", () => {
    // Both sentences used to end "message the seller from the order page". The page draws that
    // button only when `canMessageSeller` holds, which requires `!hasSupportLink`, and
    // `hasSupportLink` is true for `view_case` and `view_request` - the two actions an order with a
    // case carries. So the sentence named the one control the screen could not show in the states
    // that print it, and the assertion is on the name rather than on a render because the sentence
    // is served here and printed by whichever screen reads the refusal.
    for (const sentence of [CASE_NOTE_CLOSED, CASE_NOTE_WITH_TEAM]) {
      expect(sentence).toContain("use the contact page");
      expect(sentence).not.toContain("message the seller");
    }
  });
});
