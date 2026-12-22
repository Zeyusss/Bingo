// What an operator reads when a case cannot be converted.
//
// The frame: the admin cases panel repeated the server's sentence, and the sentence was Prisma's -
// an invocation, a dist path under /tmp, and two line numbers - with the one useful clause (which
// field would not convert, and what was stored) buried behind them. The middleware's generic
// sentence is true and names neither, because the middleware does not know what was being read.
// These two routes do, and a case is the one place in this tree where the reader can act.
//
// What the sentence must not promise: the unreadable-cases panel does not repair the data.
// `recordCaseRepair` re-reads the document and refuses while it still does not convert, so the
// repair is a database one and the panel records it afterwards. A sentence that offered the panel
// as the repair would send an operator to a control that answers "this case still does not convert".
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
      // The both-types id match the case reads open with: a real client has it, and a fake without
      // it turns a conversion failure into a TypeError about the fake.
      aggregateRaw: jest.fn(),
    },
    orders: { findMany: jest.fn(), findUnique: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
const log = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => log }));
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(),
  deleteCasePhoto: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { getCase, listCases } from "../../apps/order-service/src/controllers/order/cases";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const db = prisma as any;

/** The frame's own text, with its dist path and line numbers, so the case proves they are gone. */
const conversionFailure = () =>
  Object.assign(
    new Error(
      "Invalid `db.order_cases.findUnique()` invocation in /tmp/mizan-1383-final/apps/order-service/dist/main.js:39080:36\n" +
        "Inconsistent column data: Failed to convert '\"not-a-date-mizan-1901\"' to 'DateTime' for the field 'openedAt'.",
    ),
    { code: "P2023" },
  );

// The other code for the same row, and the shape the schema-side deserialisation raises: the field
// quoted, the value "null". The sentence is built from the class and not from the code, so both
// codes have to reach it.
const conversionFailureP2032 = () =>
  Object.assign(
    new Error(
      'Error converting field "openedAt" of expected non-nullable type "DateTime", found incompatible value of "null".',
    ),
    { code: "P2032" },
  );

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const bodyOf = (res: any) => res.json.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  // `clearAllMocks` clears calls, not a queued `mockRejectedValueOnce` implementation: a test that
  // queues one and throws before it is consumed leaves it for the next test, which then fails on
  // somebody else's error.
  db.order_cases.findMany.mockReset();
  db.order_cases.aggregateRaw.mockReset();
  db.order_cases.findUnique.mockReset();
  db.orders.findUnique.mockReset();
  db.orders.findMany.mockReset();
});

describe("a case the database cannot convert", () => {
  it("tells the operator which field and which value, with no path or line number", async () => {
    db.order_cases.findMany.mockRejectedValue(conversionFailure());
    const res = makeRes();
    const next = jest.fn();

    await listCases({ query: {} } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    const body = bodyOf(res);
    // The useful half, in the sentence: the field, and the value that is stored in it.
    expect(body.message).toContain("openedAt");
    expect(body.message).toContain("not-a-date-mizan-1901");
    // The half that was the row: developer text where a person reads.
    expect(body.message).not.toMatch(/main\.js/);
    expect(body.message).not.toMatch(/\/tmp\//);
    expect(body.message).not.toMatch(/:\d+:\d+/);
    expect(body.message).not.toMatch(/Invalid `db\./);
    // The vocabulary the middleware already uses for this class, so a panel keyed on it still is.
    // The repair is a database one and the panel only records it: `recordCaseRepair` re-reads the
    // document and refuses while it still does not convert, so a sentence that offered the panel as
    // the repair would send an operator to a control that answers "this case still does not
    // convert". Both halves are asserted, because either alone reads as an instruction.
    expect(body.message).toMatch(/repaired in the database/);
    expect(body.message).toMatch(/recorded in the unreadable cases panel/);
    // The vocabulary the middleware already uses for this class, so a panel keyed on the code
    // still is: `sendApiError` carries it in `details`.
    expect(body.details).toEqual({ code: "RECORD_UNREADABLE", field: "openedAt" });
  });

  it("answers a P2032 with the same refusal, naming the field", async () => {
    db.order_cases.findMany.mockRejectedValue(conversionFailureP2032());
    const res = makeRes();
    const next = jest.fn();

    await listCases({ query: {} } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    const body = bodyOf(res);
    expect(body.message).toContain("openedAt");
    expect(body.message).toMatch(/repaired in the database/);
    expect(body.details).toEqual({ code: "RECORD_UNREADABLE", field: "openedAt" });
  });

  it("does not send a buyer to a panel only an admin has", async () => {
    // `GET /cases/:orderId` is authenticated, not admin-only, and the unreadable-cases panel exists
    // only on the admin dashboard. A buyer or a seller told to "record it in the panel on this
    // screen" is being sent to a control they cannot open - the defect this row is about, one
    // audience over.
    db.order_cases.aggregateRaw.mockRejectedValue(conversionFailure());
    const res = makeRes();

    await getCase(
      { params: { orderId: ORDER_ID }, user: { id: "buyer-1", role: "buyer" } } as any,
      res,
      jest.fn(),
    );

    const message = bodyOf(res).message;
    expect(message).toContain("openedAt");
    expect(message).toMatch(/ours to repair/);
    expect(message).not.toMatch(/panel/);
    expect(message).not.toMatch(/in the database/);
  });

  it("sends an admin to the dashboard by name, because the route cannot know which screen asked", async () => {
    // `GET /cases/:orderId` is called from two admin screens - the cases dashboard, where the panel
    // is, and the admin order page, where it is not. The sentence said "on this screen", which was
    // true on the page it was written from and false on the other one: an admin whose case read
    // failed on an order was told to use a panel that is not on that screen. The destination is
    // true from both, and the buyer's half of this pair is the case above.
    db.order_cases.aggregateRaw.mockRejectedValue(conversionFailure());
    const res = makeRes();

    await getCase(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1", role: "admin" } } as any,
      res,
      jest.fn(),
    );

    const message = bodyOf(res).message;
    // The sidebar's own words, not ours: the entry at `/dashboard/cases` reads "Cases to decide",
    // and a sentence naming the place in our words is one step short of the fix - the reader has to
    // be able to look up and see it. If that label ever changes, this line reds, which is what
    // keeps the sentence pointing at something a person can find.
    expect(message).toContain("on the Cases to decide page in the dashboard");
    expect(message).not.toMatch(/on this screen/);
    expect(message).not.toMatch(/cases dashboard/);
    // Still the two steps, and still not the panel as the repair.
    expect(message).toMatch(/repaired in the database/);
    expect(message).toMatch(/recorded in the unreadable cases panel/);
  });

  it("names the case when the route knows which one it is", async () => {
    db.order_cases.aggregateRaw.mockRejectedValue(conversionFailure());
    const res = makeRes();
    const next = jest.fn();

    await getCase(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1", role: "admin" } } as any,
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(bodyOf(res).message).toContain(ORDER_ID);
    expect(bodyOf(res).message).toContain("openedAt");
  });

  it("keeps the raw error in the log, paired with the case", async () => {
    db.order_cases.aggregateRaw.mockRejectedValue(conversionFailure());
    const res = makeRes();

    await getCase(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1", role: "admin" } } as any,
      res,
      jest.fn(),
    );

    const line = String(log.error.mock.calls.at(-1)?.[0] ?? "");
    expect(line).toContain(ORDER_ID);
    expect(line).toContain("openedAt");
    // The developer text the response no longer carries.
    expect(line).toContain("main.js:39080:36");
  });

  it("does not answer for a failure that is not a conversion", async () => {
    // The middleware's other arms are not this case's to answer: a second vocabulary on failures
    // that already have one is how two sentences for one state appear.
    const other = Object.assign(new Error("no admin account"), { code: "NO_ADMIN" });
    db.order_cases.findMany.mockRejectedValue(other);
    const res = makeRes();
    const next = jest.fn();

    await listCases({ query: {} } as any, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(other);
  });

  it("says the value is unknown rather than inventing one", async () => {
    db.order_cases.findMany.mockRejectedValue(
      Object.assign(new Error('Error converting field "helpRequestId" of expected non-nullable type "String"'), {
        code: "P2032",
      }),
    );
    const res = makeRes();

    await listCases({ query: {} } as any, res, jest.fn());

    // The P2032 shape names the field and says the value was null; it never says a value this
    // reader can print as one.
    expect(bodyOf(res).message).toContain("helpRequestId");
    expect(bodyOf(res).message).toMatch(/cannot convert|is not a value/);
  });
});
