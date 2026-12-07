// The durable audit trail: seller mutations and admin actions leave a row.
import { EventEmitter } from "events";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    audit_logs: { create: jest.fn() },
    users: { findFirst: jest.fn() },
    notifications: { findFirst: jest.fn(), create: jest.fn() },
  },
}));

import {
  AUDIT_WRITE_FAILED_TITLE,
  auditRoute,
  safeAuditMetadata,
  writeAuditLog,
} from "../../packages/libs/audit/audit-log";

const makeDb = () => ({
  audit_logs: { create: jest.fn().mockResolvedValue({}) },
  users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
  notifications: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
});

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

  it("does not turn a database failure into a 500 the action's caller has to retry", async () => {
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(writeAuditLog({ actorType: "seller", action: "x", targetType: "y" }, db)).resolves.toBeUndefined();
  });

  it("leaves a notice an admin can find when the row is lost", async () => {
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

    await writeAuditLog(
      { actorType: "admin", actorId: "a1", action: "user.block", targetType: "user", targetId: "u1", targetLabel: "Their Name" },
      db,
    );

    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: AUDIT_WRITE_FAILED_TITLE,
        receiverId: "admin-1",
        creatorId: "admin-1",
        message: expect.stringContaining("user.block"),
      }),
    });
    const notice = db.notifications.create.mock.calls[0][0].data;
    // Which action, which target, which actor - the facts someone needs to
    // reconstruct what the audit trail is missing.
    expect(notice.message).toContain("user u1");
    expect(notice.message).toContain("admin a1");
    expect(notice.message).toContain("db down");
    // The target label is free text a person typed; the audit collection keeps
    // ids and fixed words, and so does the notice about it.
    expect(notice.message).not.toContain("Their Name");
    // The console line is still there for the case where the database refuses
    // the notice as well.
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("user.block"), expect.any(Error));
  });

  it("does not fill the admin's inbox when every audit write is failing", async () => {
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    // The first failure's notice is already in the admin's list.
    db.notifications.findFirst.mockResolvedValue({ id: "notice-1" });
    jest.spyOn(console, "error").mockImplementation(() => {});

    await writeAuditLog({ actorType: "admin", actorId: "a1", action: "user.block", targetType: "user", targetId: "u1" }, db);
    await writeAuditLog({ actorType: "admin", actorId: "a1", action: "user.block", targetType: "user", targetId: "u2" }, db);

    // Both failures looked for an existing notice; only the first one wrote a
    // new one. Without this the case passes when nothing is reported at all.
    expect(db.notifications.findFirst).toHaveBeenCalledTimes(2);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("says on the console when there is no admin to tell", async () => {
    const db = makeDb();
    db.audit_logs.create.mockRejectedValue(new Error("db down"));
    db.users.findFirst.mockResolvedValue(null);
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      writeAuditLog({ actorType: "admin", action: "user.block", targetType: "user", targetId: "u1" }, db),
    ).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("No admin account exists"));
    expect(db.notifications.create).not.toHaveBeenCalled();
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

  it("does not leave an unhandled rejection when the audit write rejects", async () => {
    // `res.on("finish")` has no caller to catch this: without a guard the
    // rejection is unhandled, and an unhandled rejection takes the process down
    // rather than the request.
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const db = makeDb();
      const write = jest.fn().mockRejectedValue(new Error("audit collection is gone"));
      run(auditRoute("product.update", "product", { idParam: "productId" }, db, write),
        { seller, params: { productId: "p1" }, body: {} }, 200, { ok: true });
      await new Promise((r) => setTimeout(r, 20));

      expect(write).toHaveBeenCalledTimes(1);
      expect(rejections).toEqual([]);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("product.update"),
        expect.any(Error),
      );
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("writes nothing when the request failed", async () => {
    const db = makeDb();
    run(auditRoute("product.update", "product", { idParam: "productId" }, db),
      { seller, params: { productId: "p1" }, body: {} }, 409, { message: "no" });
    await new Promise((r) => setImmediate(r));
    expect(db.audit_logs.create).not.toHaveBeenCalled();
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
