// The note a buyer writes is what the seller answers and what an admin decides on, and it
// was five characters: "باظ" and "bad" both cleared it, so the seller read a request that
// said nothing. Twenty characters is the bar now, in @packages/utils/case-note, and both
// ends measure by it: the ask route refuses under it, and the case-open route refuses to
// open a case on a request that does not meet it.
//
// The open route is belt-and-braces rather than the first prompt. The reason and the note
// are chosen when the buyer messages the seller, and the case copies the reason off the
// request, so a second prompt at open would ask the buyer to retype what they just wrote.
// What it must not do is copy silence onto a case: an older row written under the old bar,
// or an API call that skipped the ask route, has to be refused and named.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    // master's openCase resolves the return window from the order's lines and their
    // products (orderReturnWindowDays). One line, one product, a 30-day window: the
    // widest the schema allows, so the case deadline is the delivery date plus 30 days and
    // the spec is asserting the route rather than a number it cannot see.
    order_items: { findMany: jest.fn() },
    products: { findMany: jest.fn() },
    // aggregateRaw is declared because the ask route now asks the open-case question in the
    // database's own types as well as through the typed filter: a double without it throws and the
    // route answers 500, which reads as "the ask failed" rather than "the fake lost a shape".
    order_cases: { findFirst: jest.fn(), create: jest.fn(), aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    case_events: { create: jest.fn() },
    help_requests: { findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    shops: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
  };
  return { __esModule: true, default: prisma };
});
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
jest.mock("../../apps/order-service/src/utils/help-request-notify", () => ({
  notifySellerOfHelpRequest: jest.fn(async () => null),
}));

// The case read signs photo URLs at read time through ImageKit, which this spec does not
// exercise: mocked so the module graph does not need the image service configured.
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => {}),
}));
import prisma from "@packages/libs/prisma";
import { CASE_NOTE_MIN_CHARS } from "@packages/utils/case-note";
import { createHelpRequest, openCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;

const ORDER = {
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Delivered",
  isDeleted: false,
  refundStatus: null,
  estimatedDeliveryAt: new Date("2026-11-20T10:00:00Z"),
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (handler: any, body: any) => {
  const res = makeRes();
  const next = jest.fn();
  await handler({ params: {}, body, user: { id: "buyer-1", role: "user" } } as any, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({ ...ORDER });
  db.order_cases.findFirst.mockResolvedValue(null);
  db.help_requests.create.mockImplementation(async ({ data }: any) => ({ id: "req-1", ...data }));
  db.order_items.findMany.mockResolvedValue([{ productId: "p1" }]);
  db.products.findMany.mockResolvedValue([{ returnWindowDays: 30 }]);
  db.$transaction.mockImplementation(async (fn: any) => fn(transactionView(db)));
});

describe("the ask the buyer writes", () => {
  it("is twenty characters, not the five it was", () => {
    // The number itself, pinned: a refusal test that only reads the constant passes at
    // any value, and five is the value that let a one-word answer through.
    expect(CASE_NOTE_MIN_CHARS).toBe(20);
  });

  it("refuses a note under the bar, which five characters used to accept", async () => {
    const { res, body } = await call(createHelpRequest, {
      orderId: "order-1",
      type: "damaged",
      message: "الشاشة مكسورة",
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.message).toBe(
      "Say what happened in at least 20 characters, so the seller can answer without asking you first.",
    );
    // Nothing was written, so the buyer's draft is still theirs to send again.
    expect(db.help_requests.create).not.toHaveBeenCalled();
  });

  it("refuses a note that carries a phone number, with the chat screen's own sentence", async () => {
    // The buyer typed contact details into the help request. The chat guard's copy is the same map
    // the socket answers with, so the two surfaces cannot say different things about one refusal,
    // and the refusal happens before the request is created rather than after it.
    const { res, body } = await call(createHelpRequest, {
      orderId: "order-1",
      type: "damaged",
      message: "الشاشة مكسورة كلمني على 01012345678",
    });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.message).toBe(
      "Phone numbers can't be sent in chat. Keep the sale on Bingo so you're covered.",
    );
    expect(db.help_requests.create).not.toHaveBeenCalled();
  });

  it("accepts a line that says what happened and where", async () => {
    const { res } = await call(createHelpRequest, {
      orderId: "order-1",
      type: "damaged",
      message: "الشاشة مكسورة والكرتونة كانت مفتوحة",
    });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(db.help_requests.create).toHaveBeenCalledTimes(1);
  });
});

describe("opening a case on what is already on file", () => {
  it("refuses a request whose note is under the bar, and names the note", async () => {
    db.help_requests.findFirst.mockResolvedValue({
      id: "req-1",
      orderId: "order-1",
      type: "damaged",
      message: "الشاشة مكسورة",
      createdAt: new Date("2026-11-01T10:00:00Z"),
      caseUnlockedAt: new Date("2026-11-03T10:00:00Z"),
      caseOpenedAt: null,
    });

    const { res, body } = await call(openCase, { orderId: "order-1" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body.message).toContain("shorter than 20 characters");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a request that carries no reason, and names the reason", async () => {
    db.help_requests.findFirst.mockResolvedValue({
      id: "req-1",
      orderId: "order-1",
      type: "",
      message: "الشاشة مكسورة والكرتونة كانت مفتوحة",
      createdAt: new Date("2026-11-01T10:00:00Z"),
      caseUnlockedAt: new Date("2026-11-03T10:00:00Z"),
      caseOpenedAt: null,
    });

    const { res, body } = await call(openCase, { orderId: "order-1" });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body.message).toContain("no reason");
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

// The ask route's open-case gate asked only the typed filter, so a case whose orderId is a plain
// string - six live rows hold one, and the partial unique index treats a string key and an ObjectId
// key as different entries - was invisible to it. The buyer was told nothing, asked again, and a
// second request is what makes a second case possible on a route that claims per request rather
// than per order.
describe("the ask route asks the open-case question in the database's own types", () => {
  it("refuses a second ask when the only open case is a string-keyed row", async () => {
    db.order_cases.findFirst.mockResolvedValue(null);
    // One both-types read, answering the whole row: the match speaks the database's types and the
    // row that holds a plain string `_id` comes back with it rather than being dropped by a typed
    // read of the ids afterwards.
    db.order_cases.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: "64b7f0f0f0f0f0f0f0f0f0f1" },
        orderId: "order-1",
        status: "open",
        openedAt: { $date: "2026-12-10T10:00:00.000Z" },
      },
    ]);

    const { res, body } = await call(createHelpRequest, {
      orderId: "order-1",
      type: "damaged",
      message: "The parcel arrived damaged at the corner",
    });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(body.message)).toContain("already has a case open");
    expect(db.help_requests.create).not.toHaveBeenCalled();
  });
});
