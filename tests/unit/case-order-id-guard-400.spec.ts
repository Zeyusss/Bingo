// The two `/cases/:orderId` routes refuse an order id that is not 24 hex, and one of them had
// nothing pinning it.
//
// Both routes hand a caller-supplied id to the same both-types match, `$in: [{ $oid: id }, id]`
// (`orderIdEitherType`, utils/order-case-rows.ts:48), and that match only parses for 24 hex
// characters: anything else is a driver parse error, and each route's catch turns it into a 500
// about a request the caller can see is malformed. So each validates the shape first and answers
// 400.
//
// The case read's guard was pinned (`case-getcase-string-order-id.spec.ts:108`) and the note
// route's was not: no spec contained the sentence and none imported `addBuyerCaseNote`, so
// deleting `cases.ts:1414` left every suite green. That is the worse of the two shapes, not the
// better one - a guard with no case anywhere reads as unreviewed, while a guard with a case next
// door reads as covered, and the reader stops there.
//
// So this is one table over both routes, with the three cases the order routes get in
// `malformed-order-id-refusal.spec.ts`:
//
// 1. a malformed id is a 400, not the driver error the catch would answer;
// 2. nothing is read and nothing is written - the ownership read, the case read and the note
//    write are all uncalled - which is what pins "refused before the work" rather than
//    "eventually refused", and which also says WHICH check refused: the ownership check answers
//    404 "Order not found.", so a 400 with `orders.findUnique` uncalled cannot have been it;
// 3. a 24-hex id goes all the way through, so a guard that refused everything would fail.
//
// The absence assertions carry this file rather than the sentence. A case that only checked the
// message would pass on a route that had stopped reading the id at all and started answering the
// same words from somewhere else.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn() },
    case_events: { findMany: jest.fn(), create: jest.fn() },
    shops: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { addBuyerCaseNote, getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a1";

const theCase = {
  id: CASE_ID,
  orderId: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_received",
  status: "awaiting_seller",
  openedAt: new Date("2026-12-10T10:00:00Z"),
  photos: null,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

type Route = {
  name: string;
  /** The reads and writes this route makes once it is past the id check. */
  work: () => { label: string; fn: jest.Mock }[];
  request: (id: string) => any;
};

const ROUTES: Route[] = [
  {
    name: "GET /cases/:orderId",
    work: () => [
      { label: "the case read", fn: db.order_cases.aggregateRaw },
      { label: "the case row", fn: db.order_cases.findFirst },
    ],
    request: (id) => ({ params: { orderId: id }, user: { id: "buyer-1" } }),
  },
  {
    name: "POST /cases/:orderId/note",
    // The ownership read is in the list as well as the case read: it is the check that would
    // answer 404 for a well-formed id, so its absence is what tells this file the 400 came from
    // the id guard and not from a refusal one step later.
    work: () => [
      { label: "the ownership read", fn: db.orders.findUnique },
      { label: "the case read", fn: db.order_cases.aggregateRaw },
      { label: "the note write", fn: db.case_events.create },
    ],
    request: (id) => ({
      params: { orderId: id },
      // Over the minimum, so the only thing that can stop this route before the case read is the
      // id check: a note that is too short is its own 400 and would hide the one under test.
      body: { message: "The parcel never arrived and nobody has answered." },
      user: { id: "buyer-1" },
    }),
  },
];

const HANDLERS: Record<string, (req: any, res: any, next: any) => any> = {
  "GET /cases/:orderId": getCase,
  "POST /cases/:orderId/note": addBuyerCaseNote,
};

const call = async (route: Route, id: string) => {
  const res = makeRes();
  const next = jest.fn();
  await HANDLERS[route.name](route.request(id), res as any, next);
  return { res, next };
};

/** Every id shape a caller can send that the driver cannot parse as an ObjectId. */
const MALFORMED = [
  "not-an-id",
  "123",
  ORDER_ID.slice(0, 23),
  `${ORDER_ID}0`,
  "64b7f0f0f0f0f0f0f0f0f0fz",
  "",
];

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockResolvedValue({ ...theCase });
  db.case_events.findMany.mockResolvedValue([]);
  db.case_events.create.mockResolvedValue({});
  db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-1" });
  db.orders.findUnique.mockResolvedValue({ id: ORDER_ID, userId: "buyer-1", isDeleted: false });
});

describe.each(ROUTES)("$name refuses a caller-supplied id that is not 24 hex", (route) => {
  it("answers a 400 about the id, not the driver error the catch would give", async () => {
    for (const id of MALFORMED) {
      const { res, next } = await call(route, id);

      expect(res.status).toHaveBeenCalledWith(400);
      // `next` is the failure arm on both routes: a parse error the driver throws lands there
      // and the app answers 500, which is indistinguishable from a read that failed on a good id.
      expect(next).not.toHaveBeenCalled();
    }
  });

  it("refuses before it reads or writes anything, which is what names the check that refused", async () => {
    for (const id of MALFORMED) {
      const { res } = await call(route, id);
      expect(res.status).toHaveBeenCalledWith(400);

      for (const step of route.work()) {
        expect({ step: step.label, called: step.fn.mock.calls.length }).toEqual({
          step: step.label,
          called: 0,
        });
      }
    }
  });

  it("lets a 24-hex id through to the work", async () => {
    // The control. A guard that refused everything satisfies both cases above and takes the route
    // away from every caller, so each step the route takes after the check has to run here.
    const { res, next } = await call(route, ORDER_ID);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(400);
    for (const step of route.work()) {
      expect({ step: step.label, called: step.fn.mock.calls.length > 0 }).toEqual({
        step: step.label,
        called: true,
      });
    }
  });
});
