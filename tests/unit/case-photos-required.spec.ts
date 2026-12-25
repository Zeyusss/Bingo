// A photo is evidence in a case, so where it is required it is required in the route: the
// form is a convenience, and an API call that skipped it would otherwise open a damaged-item
// case with nothing to look at.
//
// Required for damaged and not_as_described, where the photo IS the evidence. Not required
// for not_received - there is nothing to photograph, the evidence is the tracking - and not
// for other, which is unbounded and would be a rule nobody can satisfy consistently.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    // master's openCase resolves the return window from the order's lines and their
    // products (orderReturnWindowDays). One line, one product, a 30-day window: the
    // widest the schema allows, so the case deadline is the delivery date plus 30 days and
    // the spec is asserting the route rather than a number it cannot see.
    order_items: { findMany: jest.fn() },
    products: { findMany: jest.fn() },
    order_cases: { aggregateRaw: jest.fn(async () => []), findFirst: jest.fn(), create: jest.fn() },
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
  notifySellerHelpRequest: jest.fn(),
  notifySellerOfHelpRequest: jest.fn(async () => null),
}));
jest.mock("../../apps/order-service/src/utils/case-owner", () => ({
  pickCaseOwner: jest.fn(async () => "admin-1"),
}));
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  CASE_PHOTO_FOLDER: "/case_photos",
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
jest.mock("@packages/libs/validation/validateImageBase64", () => ({
  isValidImageBase64: (file: string) => typeof file === "string" && file.startsWith("data:image/"),
}));

import prisma from "@packages/libs/prisma";
import { deleteCasePhoto, uploadCasePhoto } from "@packages/libs/imagekit/case-photos";
import { openCase, uploadCasePhotoHandler } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;

const NOTE = "الشاشة مكسورة من فوق والكرتونة كانت مفتوحة";

// The dates below are relative to the run, not fixed.
//
// `openCase` asks `caseEligibility` whether the order's return window is still open, and that
// answer reads the clock: the window is the delivery date plus the product's 30 days, and it
// shuts at the end of that day in Cairo (`caseWindowClosesAt`). Fixed dates made this file a
// calendar event. On 2026-12-25 it was green in CI at 21:46Z and red at 22:16Z, with no code
// change behind the difference: `deliveredAt` was 2026-11-25, so the window's last day was that
// same day and it closed at 22:00Z. The base commit reds the same five cases tonight, which is
// what a clock in a fixture looks like.
//
// Ten days after delivery leaves twenty days of window, which is the state every case here is
// written for: a delivered order, no case open, no refund on it, and a buyer still inside the
// window. Nothing in this file asserts a date, so moving them moves no assertion.
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

const request = (type: string) => ({
  id: "req-1",
  orderId: "order-1",
  type,
  message: NOTE,
  createdAt: daysAgo(50),
  caseUnlockedAt: daysAgo(45),
  caseOpenedAt: null,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const open = async (body: any) => {
  const res = makeRes();
  const next = jest.fn();
  await openCase({ params: {}, body, user: { id: "buyer-1", role: "user" } } as any, res, next);
  return { res, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({
    id: "order-1",
    userId: "buyer-1",
    shopId: "shop-1",
    status: "Delivered",
    isDeleted: false,
    refundStatus: null,
    estimatedDeliveryAt: daysAgo(15),
    // Delivered ten days ago. The route takes the LATER of two arms - the estimate plus the
    // product's 30 days, and the delivery plus the same 30 - so the delivery is the binding arm
    // here and the window has twenty days left when the case is opened. The estimate sits five
    // days before the delivery, as it does on a real order, and both are far enough back that
    // `caseUnlockAt` (the estimate plus the seller's 48 hours) has passed.
    deliveredAt: daysAgo(10),
  });
  db.order_cases.findFirst.mockResolvedValue(null);
  db.order_cases.create.mockImplementation(async ({ data }: any) => ({ id: "case-1", ...data }));
  db.order_items.findMany.mockResolvedValue([{ productId: "p1" }]);
  db.products.findMany.mockResolvedValue([{ returnWindowDays: 30 }]);
  db.$transaction.mockImplementation(async (fn: any) => fn(transactionView(db)));
  db.help_requests.updateMany.mockResolvedValue({ count: 1 });
  db.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("the photo rule", () => {
  it("refuses a damaged-item case with no photo, and says a photo is what is missing", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("damaged"));

    const { res, body } = await open({ orderId: "order-1" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.message).toContain("at least one photo");
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a not-as-described case with no photo", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("not_as_described"));

    const { res } = await open({ orderId: "order-1" });

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("opens a not-received case with no photo, because the tracking is the evidence", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("not_received"));

    const { res } = await open({ orderId: "order-1" });

    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("stores the photo on the case when there is one", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("damaged"));

    const { res } = await open({
      orderId: "order-1",
      photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }],
    });

    expect(res.status).toHaveBeenCalledWith(201);
    const written = db.order_cases.create.mock.calls[0][0].data;
    expect(written.photos).toEqual([{ fileId: "file-1", path: "/case_photos/p1.webp" }]);
  });

  // The upload happens before the case exists, so a refusal after it used to leave the
  // file in the store with nothing referring to it and nothing that ever deletes it. The
  // designed paths did that: a note under the minimum, a request with no reason, a case
  // that may not open. These two cases are the difference between the delete existing and
  // the delete being called.
  it("deletes the uploaded photos when the open is refused", async () => {
    // A request whose note is under the minimum: the buyer uploaded first, then failed
    // the note check.
    db.help_requests.findFirst.mockResolvedValue({ ...request("damaged"), message: "قصير" });

    const { res } = await open({
      orderId: "order-1",
      photos: [
        { fileId: "file-1", path: "/case_photos/p1.webp" },
        { fileId: "file-2", path: "/case_photos/p2.webp" },
      ],
    });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(deleteCasePhoto).toHaveBeenCalledTimes(2);
    expect(deleteCasePhoto).toHaveBeenCalledWith("file-1");
    expect(deleteCasePhoto).toHaveBeenCalledWith("file-2");
  });

  it("deletes the uploaded photos when the insert throws", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("damaged"));
    // The claim on the order loses to somebody else, which is the refusal an insert can
    // come back with after the photos are already in the store.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    const { res } = await open({
      orderId: "order-1",
      photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }],
    });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(deleteCasePhoto).toHaveBeenCalledWith("file-1");
  });

  it("deletes the uploaded photos when the insert throws something this route does not name", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("damaged"));
    db.order_cases.create.mockRejectedValueOnce(new Error("mongo went away"));

    const res = makeRes();
    const next = jest.fn();
    await openCase(
      { params: {}, body: { orderId: "order-1", photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1", role: "user" } } as any,
      res,
      next,
    );

    // The failure reaches the error middleware as a 500, and the photo still goes back:
    // no case exists, so nothing would ever read or remove it.
    expect(next).toHaveBeenCalled();
    expect(deleteCasePhoto).toHaveBeenCalledWith("file-1");
  });

  it("keeps the photos when the case is created, even if answering the request then throws", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("damaged"));

    // The case exists at this point, so the photo is its evidence: a throw on the way out
    // must not hand it back. Without the guard that says so, the catch at the bottom of
    // the route deletes the evidence of a case that was opened.
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn(() => {
      throw new Error("the response died on the way out");
    });
    const next = jest.fn();
    await openCase(
      { params: {}, body: { orderId: "order-1", photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }] }, user: { id: "buyer-1", role: "user" } } as any,
      res,
      next,
    );

    expect(db.order_cases.create).toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
    expect(deleteCasePhoto).not.toHaveBeenCalled();
  });

  it("keeps the photos when the case is created", async () => {    db.help_requests.findFirst.mockResolvedValue(request("damaged"));

    const { res } = await open({
      orderId: "order-1",
      photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }],
    });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(deleteCasePhoto).not.toHaveBeenCalled();
  });

  it("still answers the refusal when the delete itself fails", async () => {
    db.help_requests.findFirst.mockResolvedValue({ ...request("damaged"), message: "short" });
    (deleteCasePhoto as jest.Mock).mockResolvedValueOnce(false);

    const { res, body } = await open({
      orderId: "order-1",
      photos: [{ fileId: "file-1", path: "/case_photos/p1.webp" }],
    });

    // A file that would not go is logged, not turned into a 500: the refusal is the
    // answer the buyer needs, and the object it leaves is unreachable through this app.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(body.message).toContain("shorter than");
  });

  it("ignores a photo path this app did not write, so it cannot be a handle on somebody else's file", async () => {
    db.help_requests.findFirst.mockResolvedValue(request("damaged"));

    const { res, body } = await open({
      orderId: "order-1",
      photos: [{ fileId: "file-x", path: "/seller_verification/somebody-else.pdf" }],
    });

    // Dropped rather than stored, which leaves the case with no photo - and a damaged
    // case with no photo is refused.
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.message).toContain("at least one photo");
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

// The upload route stores a whole batch under one call, so it owns the exit that happens
// inside its own loop: a buyer who sends three photos and loses the connection on the
// second used to leave the first in the store with no case row, no refusal sentence and
// nothing that would ever remove it.
describe("the upload route", () => {
  const upload = async (body: any) => {
    const res = makeRes();
    const next = jest.fn();
    await uploadCasePhotoHandler(
      { params: {}, body, user: { id: "buyer-1", role: "user" } } as any,
      res,
      next,
    );
    return { res, next, body: res.json.mock.calls[0]?.[0] };
  };

  const photo = (name: string) => ({ file: `data:image/png;base64,${name}`, fileName: `${name}.png` });

  it("stores every photo in a batch and answers with them in the order they were sent", async () => {
    (uploadCasePhoto as jest.Mock)
      .mockResolvedValueOnce({ fileId: "file-1", path: "/case_photos/p1.webp" })
      .mockResolvedValueOnce({ fileId: "file-2", path: "/case_photos/p2.webp" });

    const { res, body } = await upload({ files: [photo("a"), photo("b")] });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(body.photos).toEqual([
      { fileId: "file-1", path: "/case_photos/p1.webp" },
      { fileId: "file-2", path: "/case_photos/p2.webp" },
    ]);
  });

  it("gives back the photos it already stored when a later upload in the batch throws", async () => {
    (uploadCasePhoto as jest.Mock)
      .mockResolvedValueOnce({ fileId: "file-1", path: "/case_photos/p1.webp" })
      .mockRejectedValueOnce(new Error("imagekit is down"));

    const { res, next } = await upload({ files: [photo("a"), photo("b")] });

    // The file the loop had already stored is deleted, and the failure still reaches the
    // error handler rather than being swallowed into a 201 with one photo.
    expect(deleteCasePhoto).toHaveBeenCalledTimes(1);
    expect(deleteCasePhoto).toHaveBeenCalledWith("file-1");
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(201);
  });

  it("stores nothing when one payload in the batch is not an image", async () => {
    const { res, body } = await upload({ files: [photo("a"), { file: "not-an-image", fileName: "b.txt" }] });

    // Checked before anything is stored, so the good file in the batch is not uploaded and
    // then thrown away.
    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.message).toContain("not an image");
    expect(uploadCasePhoto).not.toHaveBeenCalled();
    expect(deleteCasePhoto).not.toHaveBeenCalled();
  });

  it("refuses a batch larger than a case can carry, before storing any of it", async () => {
    const { res, body } = await upload({ files: [photo("a"), photo("b"), photo("c"), photo("d"), photo("e"), photo("f")] });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.message).toContain("up to 5 photos");
    expect(uploadCasePhoto).not.toHaveBeenCalled();
  });
});
