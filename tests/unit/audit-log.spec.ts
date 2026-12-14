// The durable audit trail: seller mutations and admin actions leave a row.
import { EventEmitter } from "events";

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { audit_logs: { create: jest.fn() } } }));

import { auditRoute, safeAuditMetadata, writeAuditLog } from "../../packages/libs/audit/audit-log";

const makeDb = () => ({ audit_logs: { create: jest.fn().mockResolvedValue({}) } });

const run = (mw: any, req: any, status: number, payload?: any) => {
  const res: any = new EventEmitter();
  res.statusCode = status;
  res.json = (p: any) => p;
  mw(req, res, jest.fn());
  if (payload !== undefined) res.json(payload);
  res.emit("finish");
};

describe("writeAuditLog", () => {
  it("writes the row", async () => {
    const db = makeDb();
    await writeAuditLog({ actorType: "admin", actorId: "a1", action: "user.block", targetType: "user", targetId: "u1" }, db);
    expect(db.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ actorType: "admin", actorId: "a1", action: "user.block", targetType: "user", targetId: "u1", shopId: null }),
    });
  });

  it("swallows a database failure so the action it describes is not turned into a 500", async () => {
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(writeAuditLog({ actorType: "seller", action: "x", targetType: "y" }, db)).resolves.toBeUndefined();
  });

  it("still swallows when the options object is passed and the flag is not set", async () => {
    // The swallow is the default, not a side effect of the options object being absent: a
    // caller that passes `{}` gets the same behaviour as one that passes nothing.
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      writeAuditLog(
        { actorType: "admin", action: "order.reconciliation_closed_refunded", targetType: "order" },
        db,
        {},
      ),
    ).resolves.toBeUndefined();
  });

  it("rethrows when the caller asks it to, so the write it describes can abort", async () => {
    // Row 1247: inside a transaction the audit row is part of the write, so a failure has to
    // reach the transaction and roll it back. This is the only mode where the caller wants
    // the throw, and it is opt-in.
    const db = makeDb();
    const failure = new Error("db down");
    db.audit_logs.create.mockRejectedValue(failure);
    jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      writeAuditLog(
        { actorType: "admin", action: "order.reconciliation_chargeback_lost", targetType: "order" },
        db,
        { throwOnFailure: true },
      ),
    ).rejects.toThrow(failure);
  });

  it("does not let a dead sink turn a failed write into a rejection", async () => {
    // The sink was a bare console.error, so a stderr that refused the write - an
    // EPIPE on a pipe whose reader had gone - threw out of the catch. The seller
    // routes call this from a `finish` listener with the promise discarded, so
    // that throw was an unhandled rejection after a 200, and in Node an
    // unhandled rejection ends the process.
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => {
      throw new Error("EPIPE");
    });
    await expect(writeAuditLog({ actorType: "seller", action: "x", targetType: "y" }, db)).resolves.toBeUndefined();
  });
});

describe("auditRoute", () => {
  const seller = { id: "sel1", shop: { id: "shop1" } };

  it("records who, what and the NAMES of the fields sent, never their values", async () => {
    const db = makeDb();
    run(auditRoute("product.update", "product", { idParam: "productId" }, db),
      { seller, params: { productId: "p1" }, body: { title: "secret title", stock: 5 } }, 200, { ok: true });
    await new Promise((r) => setImmediate(r));
    const data = db.audit_logs.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ actorType: "seller", actorId: "sel1", shopId: "shop1", action: "product.update", targetType: "product", targetId: "p1" });
    expect(data.metadata).toEqual({ fields: ["title", "stock"] });
    expect(JSON.stringify(data)).not.toContain("secret title");
  });

  it("keeps the ordinary keys that carry a digit or a dash", async () => {
    const db = makeDb();
    run(auditRoute("address.update", "address", { idParam: "productId" }, db),
      { seller, params: { productId: "p1" }, body: { address2: "x", "line-1": "y", "two words": "z" } }, 200, { ok: true });
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create.mock.calls[0][0].data.metadata).toEqual({ fields: ["address2", "line-1"] });
  });

  it("keeps a free-text JSON key out of the audit row", async () => {
    const db = makeDb();
    const longKey = "x".repeat(200);
    run(auditRoute("product.update", "product", { idParam: "productId" }, db),
      {
        seller,
        params: { productId: "p1" },
        body: { title: "t", stock: 1, ["note: this is a sentence a seller typed"]: 1, [longKey]: 1 },
      }, 200, { ok: true });
    await new Promise((r) => setImmediate(r));
    const data = db.audit_logs.create.mock.calls[0][0].data;
    expect(data.metadata).toEqual({ fields: ["title", "stock"] });
  });

  it("takes the target id and label from the response on a create", async () => {
    const db = makeDb();
    run(auditRoute("product.create", "product", { bodyKey: "product", labelField: "title" }, db),
      { seller, params: {}, body: {} }, 201, { product: { id: "new1", title: "Blue shirt" } });
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create.mock.calls[0][0].data).toMatchObject({ targetId: "new1", targetLabel: "Blue shirt" });
  });

  it("uses the shop as the target of a shop action", async () => {
    const db = makeDb();
    run(auditRoute("shop.delete", "shop", {}, db), { seller, params: {}, body: {} }, 200, {});
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create.mock.calls[0][0].data).toMatchObject({ targetType: "shop", targetId: "shop1" });
  });

  it("writes nothing when the request failed", async () => {
    const db = makeDb();
    run(auditRoute("product.update", "product", { idParam: "productId" }, db),
      { seller, params: { productId: "p1" }, body: {} }, 409, { message: "no" });
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create).not.toHaveBeenCalled();
  });

  it("survives a failed write and a dead sink in the finish listener", async () => {
    // Jest fails a test on an unhandled rejection, so the proof here is that
    // this case finishes at all: before the fix the throw escaped this listener,
    // which has nothing above it to catch, and the 200 had already gone out.
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => {
      throw new Error("EPIPE");
    });
    run(auditRoute("shop.delete", "shop", {}, db), { seller, params: {}, body: {} }, 200, {});
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create).toHaveBeenCalledTimes(1);
  });

  // The target is not always in the path or the response: a seller reporting a review
  // sends the review's id in the body and gets the report row back, and the review is what
  // an admin filters the trail by.
  it("takes the target id from the request body when the route names it there", async () => {
    const db = makeDb();
    const reviewId = "64b7f0f0f0f0f0f0f0f0f0f0";
    run(auditRoute("review.report", "review", { bodyField: "reviewId" }, db),
      { seller, params: {}, body: { reviewId, reason: "spam" } }, 201, { success: true, report: { id: "rep1" } });
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create.mock.calls[0][0].data).toMatchObject({
      action: "review.report",
      targetType: "review",
      targetId: reviewId,
    });
  });

  it("refuses a body field that is not an id, rather than storing what the caller wrote", async () => {
    // The field is a caller's string until it is checked, and this collection is kept for
    // good: a sentence here would be free text in the one place the module keeps none.
    const db = makeDb();
    run(auditRoute("review.report", "review", { bodyField: "reviewId" }, db),
      { seller, params: {}, body: { reviewId: "not an id: delete my competitor's review" } }, 201, { success: true });
    await new Promise((r) => setImmediate(r));
    const data = db.audit_logs.create.mock.calls[0][0].data;
    expect(data.targetId).toBeNull();
    expect(JSON.stringify(data)).not.toContain("competitor");
  });

  it("keeps a fixed-vocabulary body field, and drops a value that is not one of its words", async () => {
    // The field NAMES cannot say which document an upload replaced, so the route asks for
    // that one value; it goes through the same filter every other metadata value does.
    const db = makeDb();
    run(auditRoute("seller.verification_document", "seller", { enumFields: ["documentType"] }, db),
      { seller, params: {}, body: { documentType: "idFront", imageData: "data:image/webp;base64,AAAA" } }, 200, {});
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create.mock.calls[0][0].data.metadata).toEqual({
      fields: ["documentType", "imageData"],
      documentType: "idFront",
    });

    const second = makeDb();
    run(auditRoute("seller.verification_document", "seller", { enumFields: ["documentType"] }, second),
      { seller, params: {}, body: { documentType: "a sentence the seller typed" } }, 200, {});
    await new Promise((r) => setImmediate(r));
    const data = second.audit_logs.create.mock.calls[0][0].data;
    expect(data.metadata.documentType).toBeUndefined();
    expect(data.metadata.droppedKeys).toEqual(["documentType"]);
  });
});

describe("safeAuditMetadata", () => {
  it("keeps ids, numbers, booleans, fixed words and field-name lists", () => {
    expect(
      safeAuditMetadata({
        newRole: "admin",
        newSellerId: "64b7f0f0f0f0f0f0f0f0f0f0",
        page: 2,
        flag: true,
        changedFields: ["name", "role"],
      }),
    ).toEqual({ newRole: "admin", newSellerId: "64b7f0f0f0f0f0f0f0f0f0f0", page: 2, flag: true, changedFields: ["name", "role"] });
  });

  it("drops free text, emails and titles, and lists what was dropped", () => {
    const out = safeAuditMetadata({ notes: "call me at a@b.com", title: "Blue shirt", reason: "spam", fields: ["a b"] });
    expect(out).toEqual({ droppedKeys: ["notes", "title", "reason", "fields"] });
    expect(JSON.stringify(out)).not.toContain("a@b.com");
  });
});
