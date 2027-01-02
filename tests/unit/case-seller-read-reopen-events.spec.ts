// The seller's copy of a decided case, and the buyer's one request to look at it again.
//
// The read nulls `reopenRequest` for the shop and says why: a request between the buyer and the
// platform is not the shop's to read. But the same response hands `events` to every reader, and the
// request writes two of them - the buyer's note verbatim and, later, the admin's refusal reason. So a
// seller opening the case read the buyer's words in the log while the field the comment talks about
// was null. The filter is what makes the comment true; these cases assert the response, in both
// directions, so a filter that removed the log altogether would fail too.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn(async () => [{ _id: { $oid: "case-1" } }]) },
    case_events: { findMany: jest.fn() },
    shops: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), aggregate: jest.fn() },
    case_reopen_requests: { findFirst: jest.fn() },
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
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const db = prisma as any;

const BUYER_NOTE = "The crack got worse after the first wash.";
const ADMIN_REASON = "The photos do not show damage that was not there at delivery.";

const decidedCase = {
  id: "case-1",
  orderId: ORDER_ID,
  shopId: "shop-1",
  userId: "buyer-1",
  status: "decided",
  openedAt: new Date("2026-12-01T10:00:00Z"),
  decidedAt: new Date("2026-12-20T10:00:00Z"),
  decisionOutcome: "no_refund",
  reasonCode: "not_enough_evidence",
  photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }],
};

const LOG = [
  { id: "e1", caseId: "case-1", at: new Date("2026-12-02T10:00:00Z"), actorType: "buyer", kind: "opened", note: "I opened this case." },
  { id: "e2", caseId: "case-1", at: new Date("2026-12-21T10:00:00Z"), actorType: "buyer", kind: "reopen_requested", note: `the buyer asked for this case to be looked at again: ${BUYER_NOTE}` },
  { id: "e3", caseId: "case-1", at: new Date("2026-12-22T10:00:00Z"), actorType: "admin", kind: "reopen_refused", note: `the admin did not reopen this case: ${ADMIN_REASON}` },
];

const REQUEST_ROW = {
  id: "r1",
  caseId: "case-1",
  status: "refused",
  requestedAt: new Date("2026-12-21T10:00:00Z"),
  windowEndsAt: new Date("2026-12-27T10:00:00Z"),
  note: BUYER_NOTE,
  photos: [{ fileId: "file-2", path: "/case_photos/r1.webp" }],
  refusalReason: ADMIN_REASON,
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const read = async (identity: { user?: any; seller?: any }) => {
  const res = makeRes();
  const next = jest.fn();
  await getCase({ params: { orderId: ORDER_ID }, ...identity } as any, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.findFirst.mockResolvedValue({ ...decidedCase });
  db.case_events.findMany.mockResolvedValue(LOG.map((row) => ({ ...row })));
  db.shops.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === "shop-1" ? { id: "shop-1", sellerId: "seller-1" } : null,
  );
  db.orders.findUnique.mockResolvedValue({ needsReconciliationAt: null, reconciliationReason: null, chargebackLostAt: null, chargebackLostMinor: null });
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.case_reopen_requests.findFirst.mockResolvedValue({ ...REQUEST_ROW });
});

describe("the seller's copy of a decided case", () => {
  it("carries neither the buyer's request note nor the admin's reason", async () => {
    const { res, body } = await read({ seller: { id: "seller-1", role: "seller" } });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.role).toBe("seller");
    // The field was already null; this is the log beside it.
    expect(body.reopenRequest).toBeNull();
    expect(body.events.map((event: any) => event.kind)).toEqual(["opened"]);
    // Asserted on the whole payload, not on the field the filter names: a copy of either sentence
    // anywhere in the response is the leak, whatever carries it.
    const asText = JSON.stringify(body);
    expect(asText).not.toContain(BUYER_NOTE);
    expect(asText).not.toContain(ADMIN_REASON);
  });

  it("still carries the rest of the log, so the filter is not a blindfold", async () => {
    const { body } = await read({ seller: { id: "seller-1", role: "seller" } });

    expect(body.events).toHaveLength(1);
    expect(body.events[0].note).toBe("I opened this case.");
  });
});

describe("the buyer's copy of the same case", () => {
  it("carries the request and the events, because the buyer wrote them", async () => {
    const { body } = await read({ user: { id: "buyer-1", role: "user" } });

    expect(body.role).toBe("buyer");
    expect(body.reopenRequest?.request?.note).toBe(BUYER_NOTE);
    expect(body.events.map((event: any) => event.kind)).toEqual(["opened", "reopen_requested", "reopen_refused"]);
    expect(JSON.stringify(body)).toContain(BUYER_NOTE);
  });

  it("gets the request's photos as openable links, which is what the admin decides on", async () => {
    const { body } = await read({ user: { id: "buyer-1", role: "user" } });

    expect(body.reopenRequest?.request?.photoCount).toBe(1);
    expect(body.reopenRequest?.request?.photos).toEqual(["https://signed.example/case_photos/r1.webp?expires=600"]);
    // The handle stays out of every client copy, as the case's own photos already do.
    expect(JSON.stringify(body)).not.toContain("file-2");
  });
});

describe("a store that cannot answer the request read", () => {
  it("still answers the case, without the reopen block rather than with a wrong one", async () => {
    // The read that asks for the buyer's request was added last, and it is the only one in the case
    // read that could take the page down: a client without the model - an older deployment, a
    // double that was never taught it - threw, the handler answered through `next`, and the buyer's
    // whole case became unreadable over the newest thing on it. It is caught now, and the failure is
    // told apart from an empty answer: no block at all, rather than "you can ask" to a buyer who
    // may have already used their one ask.
    const saved = db.case_reopen_requests;
    delete db.case_reopen_requests;
    try {
      const { res, next, body } = await read({ user: { id: "buyer-1", role: "user" } });

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      // The case, its decision and its money are what the page is for, and they are all here.
      expect(body.case.id).toBe("case-1");
      expect(body.case.decidedAt).toBeTruthy();
      expect(body.role).toBe("buyer");
      // And the one thing this read could not establish is absent rather than guessed.
      expect(body.reopenRequest).toBeNull();
    } finally {
      db.case_reopen_requests = saved;
    }
  });

  it("answers the same read with the block when the model is there", async () => {
    // The control: without it, a read that never produced a block would pass the case above.
    const { body } = await read({ user: { id: "buyer-1", role: "user" } });
    expect(body.reopenRequest?.request?.status).toBe("refused");
  });
});
