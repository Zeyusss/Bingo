/**
 * The incident record for an unreadable case, against a disposable replica set.
 *
 * The unit cases can answer shape questions. The questions here are the store's: whether the
 * once-only guarantee is the index, whether a second discovery produces a second incident, whether a
 * repair followed by a break is a new incident while the old row stays untouched, and whether an
 * observation dated before a repair can be kept from writing a row or closing one. None of those can
 * be observed through a double.
 *
 * Sending is off in this cut (SEND_NOTICES), so the notices asserted absent here are absent by
 * design, not by accident.
 */
const url = process.env.MONGO_TEST_URL ?? "";

const crypto = require("crypto");
const { ObjectId } = require("mongodb");

let prisma: any;
let raw: any;
let incidents: any;

const oid = () => crypto.randomBytes(12).toString("hex");
const CASE_COLLECTION = "case_unreadable_incidents";
// The database the connection string names, so the raw inserts, the index work and every Prisma read
// land in the same one wherever this runs: MONGO_TEST_URL points at bingo_test here and at
// bingo_integration_test in CI, and a hardcoded name would write to a database nobody else reads.
const DB_NAME = (() => {
  const match = /^[a-z+]+:\/\/[^/]+\/([^?]+)/i.exec(url);
  if (!match) throw new Error("need a database name in MONGO_TEST_URL");
  return match[1];
})();

const makeOrder = async () => {
  const shopId = oid();
  const userId = oid();
  const row = await prisma.orders.create({
    data: {
      shopId,
      userId,
      products: [],
      total: 100,
      status: "delivered",
      paymentMethod: "card",
      platformFeeMinor: 10_00,
      platformFeeRecordedAt: new Date("2026-12-01T00:00:00Z"),
      refundedMinor: 0,
    },
    select: { id: true },
  });
  return { id: row.id as string, shopId, userId };
};

/** A case document missing the required, unique helpRequestId: the shape the row is about. */
const makeUnreadableCase = async (order: { id: string; shopId: string; userId: string }) => {
  const id = oid();
  await raw.db(DB_NAME).collection("order_cases").insertOne({
    _id: new ObjectId(id),
    orderId: new ObjectId(order.id),
    userId: new ObjectId(order.userId),
    shopId: new ObjectId(order.shopId),
    type: "not_received",
    status: "open",
    openedAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
};

const repairDocument = async (caseId: string) => {
  await raw
    .db(DB_NAME)
    .collection("order_cases")
    .updateOne({ _id: new ObjectId(caseId) }, { $set: { helpRequestId: new ObjectId(oid()) } });
};

const breakDocument = async (caseId: string) => {
  await raw.db(DB_NAME).collection("order_cases").updateOne({ _id: new ObjectId(caseId) }, { $unset: { helpRequestId: "" } });
};

const incidentsFor = (caseId: string) =>
  prisma.case_unreadable_incidents.findMany({ where: { caseId }, orderBy: { firstSeenAt: "asc" } });
const noticeCount = () => prisma.notifications.count();

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) throw new Error("need a replica set in MONGO_TEST_URL");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  incidents = require("../../apps/order-service/src/utils/case-unreadable-incidents");
  const { MongoClient } = require("mongodb");
  raw = new MongoClient(url);
  await raw.connect();
  // What `prisma db push` creates on a deploy. The once-only guarantee is this index.
  const collection = raw.db(DB_NAME).collection(CASE_COLLECTION);
  await collection.createIndex({ caseId: 1, repairEventId: 1 }, { unique: true });
  await collection.createIndex({ resolvedAt: 1, observedAt: 1 });
  // The resolved admin a notice would go to, and the id a repair records as its author.
  await prisma.users.create({
    data: {
      name: "Admin",
      email: `admin-${oid()}@example.com`,
      emailNormalised: `admin-${oid()}@example.com`,
      password: "not-a-real-password",
      role: "admin",
    },
    select: { id: true },
  });
});

afterAll(async () => {
  if (raw) await raw.close();
  if (prisma) await prisma.$disconnect();
});

describe("one incident per unresolved case", () => {
  it("records the incident and sends nothing while sending is off", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const before = await noticeCount();

    const outcome = await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T09:00:00Z"),
      runId: "run-1",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });

    expect(incidents.SEND_NOTICES).toBe(false);
    expect(outcome.status).toBe("opened");
    expect(await incidentsFor(caseId)).toHaveLength(1);
    expect(await noticeCount()).toBe(before);
  });

  it("records one incident when two sweeps discover the same break at once", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);

    const [a, b] = await Promise.all([
      incidents.reportUnreadableCase({
        db: prisma,
        now: new Date("2026-12-15T09:15:00Z"),
        runId: "run-4",
        observation: { caseId, field: "helpRequestId", step: "due" },
      }),
      incidents.reportUnreadableCase({
        db: prisma,
        now: new Date("2026-12-15T09:15:01Z"),
        runId: "run-5",
        observation: { caseId, field: "helpRequestId", step: "freeze" },
      }),
    ]);

    expect([a.status, b.status].sort()).toEqual(["already_open", "opened"]);
    expect(await incidentsFor(caseId)).toHaveLength(1);
  });

  it("joins the incident that is open when the same case is unreadable on another field", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const at = new Date("2026-12-15T09:18:00Z");

    await incidents.reportUnreadableCase({
      db: prisma,
      now: at,
      runId: "run-6",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });
    const second = await incidents.reportUnreadableCase({
      db: prisma,
      now: at,
      runId: "run-6",
      observation: { caseId, field: "type", step: "freeze" },
    });

    // One notice per unresolved case, so a second diagnostic does not mail anyone again.
    expect(second.status).toBe("already_open");
    expect(await incidentsFor(caseId)).toHaveLength(1);
  });
});

describe("a repair, and what happens after it", () => {
  it("closes the incident on a verified repair and keeps the row as history", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });

    await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T09:20:00Z"),
      runId: "run-7",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });
    await repairDocument(caseId);

    const repaired = await incidents.recordVerifiedRepair({
      db: prisma,
      caseId,
      adminId: String(admin.id),
      note: "restored the help request id from the request that opened the case",
      now: new Date("2026-12-15T09:30:00Z"),
    });
    expect(repaired.ok).toBe(true);

    const rows = await incidentsFor(caseId);
    expect(rows).toHaveLength(1);
    expect(rows[0].resolvedAt).not.toBeNull();
    expect(rows[0].resolutionNote).toContain("restored the help request id");
  });

  it("refuses a repair for a document that still does not convert", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });

    const refused = await incidents.recordVerifiedRepair({
      db: prisma,
      caseId,
      adminId: String(admin.id),
      note: "looks fine to me",
    });

    expect(refused.ok).toBe(false);
    expect(String(refused.reason)).toContain("still does not convert");
    expect(await prisma.case_events.count({ where: { caseId, kind: "repaired" } })).toBe(0);
  });

  it("refuses a repair for a case id that does not exist", async () => {
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });
    const missing = oid();

    const refused = await incidents.recordVerifiedRepair({
      db: prisma,
      caseId: missing,
      adminId: String(admin.id),
      note: "recorded against an id that is not a case",
    });

    // A null read is not a verified repair: there is no document there to have been fixed.
    expect(refused.ok).toBe(false);
    expect(String(refused.reason)).toContain("no case exists");
    expect(await prisma.case_events.count({ where: { caseId: missing, kind: "repaired" } })).toBe(0);
  });

  it("opens a new incident after a verified repair, and leaves the closed one untouched", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });

    await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T09:40:00Z"),
      runId: "run-8",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });
    await repairDocument(caseId);
    const repaired = await incidents.recordVerifiedRepair({
      db: prisma,
      caseId,
      adminId: String(admin.id),
      note: "restored the field",
      now: new Date("2026-12-15T09:45:00Z"),
    });
    expect(repaired.ok).toBe(true);

    await breakDocument(caseId);
    const second = await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T09:50:00Z"),
      runId: "run-9",
      observation: { caseId, field: "helpRequestId", step: "freeze" },
    });

    expect(second.status).toBe("opened");
    const rows = await incidentsFor(caseId);
    expect(rows).toHaveLength(2);
    expect(rows[0].resolvedAt).not.toBeNull();
    expect(rows[1].resolvedAt).toBeNull();
    expect(String(rows[1].repairEventId)).toBe(String((repaired as any).repairEventId));
  });
});

describe("an observation dated before a repair", () => {
  it("drops an observation whose document was repaired before the insert", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });

    await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T10:00:00Z"),
      runId: "run-10",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });
    await repairDocument(caseId);
    const repaired = await incidents.recordVerifiedRepair({
      db: prisma,
      caseId,
      adminId: String(admin.id),
      note: "restored the field",
      now: new Date("2026-12-15T10:05:00Z"),
    });
    expect(repaired.ok).toBe(true);

    const stale = await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T10:00:30Z"),
      runId: "run-11",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });

    expect(stale.status).toBe("no_longer_unreadable");
    expect(await incidentsFor(caseId)).toHaveLength(1);
  });

  it("writes nothing when a repair lands inside the alert's own window", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });

    const outcome = await incidents.reportUnreadableCase(
      {
        db: prisma,
        now: new Date("2026-12-15T10:40:00Z"),
        runId: "run-12",
        observation: { caseId, field: "helpRequestId", step: "due" },
      },
      {
        beforeInsert: async () => {
          await repairDocument(caseId);
          await incidents.recordVerifiedRepair({
            db: prisma,
            caseId,
            adminId: String(admin.id),
            note: "repaired while the sweep was between its read and its write",
            now: new Date("2026-12-15T10:40:01Z"),
          });
        },
      },
    );

    expect(outcome.status).toBe("repaired_during_alert");
    expect(await incidentsFor(caseId)).toHaveLength(0);
  });

  it("opens the incident a later page of the same run finds after a repair and a new break", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    const admin = await prisma.users.findFirst({ where: { role: "admin" }, select: { id: true } });

    // Page one of the run read the document before the repair.
    const pageOne = new Date("2026-12-15T11:00:00Z");
    await repairDocument(caseId);
    const repaired = await incidents.recordVerifiedRepair({
      db: prisma,
      caseId,
      adminId: String(admin.id),
      note: "restored the field",
      now: new Date("2026-12-15T11:05:00Z"),
    });
    expect(repaired.ok).toBe(true);
    await breakDocument(caseId);

    // Page one's observation is dated before the repair, so it is not a break after it.
    const fromPageOne = await incidents.reportUnreadableCase({
      db: prisma,
      now: pageOne,
      runId: "run-13",
      observation: { caseId, field: "helpRequestId", step: "due" },
    });
    expect(fromPageOne.status).toBe("repaired_during_alert");

    // Page two of the same run read the page after the break, so its observation is a real
    // recurrence and must open an incident keyed on the repair that came before it.
    const fromPageTwo = await incidents.reportUnreadableCase({
      db: prisma,
      now: new Date("2026-12-15T11:10:00Z"),
      runId: "run-13",
      observation: { caseId, field: "helpRequestId", step: "freeze" },
    });

    expect(fromPageTwo.status).toBe("opened");
    const rows = await incidentsFor(caseId);
    expect(rows).toHaveLength(1);
    expect(String(rows[0].repairEventId)).toBe(String((repaired as any).repairEventId));
  });
});

describe("the index probe", () => {
  it("reads the database and refuses to alert when the unique index is missing", async () => {
    const order = await makeOrder();
    const caseId = await makeUnreadableCase(order);
    await raw.db(DB_NAME).collection(CASE_COLLECTION).dropIndex("caseId_1_repairEventId_1");

    try {
      const readiness = await incidents.incidentIndexReady(prisma);
      expect(readiness.ready).toBe(false);
      expect(String(readiness.reason)).toContain("(caseId, repairEventId)");

      const outcome = await incidents.reportUnreadableCase(
        {
          db: prisma,
          now: new Date("2026-12-15T10:20:00Z"),
          runId: "run-14",
          observation: { caseId, field: "helpRequestId", step: "due" },
        },
        { indexReady: readiness.ready },
      );

      expect(outcome.status).toBe("failed");
      expect(String((outcome as any).error)).toContain("unique index");
      expect(await incidentsFor(caseId)).toHaveLength(0);
    } finally {
      await raw
        .db(DB_NAME)
        .collection(CASE_COLLECTION)
        .createIndex({ caseId: 1, repairEventId: 1 }, { unique: true });
    }
  });
});
