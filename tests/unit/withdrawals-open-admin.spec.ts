// The withdrawals switch as the admin dashboard reads and writes it.
//
// Four states, and the whole point of the body naming them is that three of them are closed for
// three different reasons: nobody has opened it, an admin closed it, or the column holds something
// this platform cannot read. A screen that received only a boolean could not tell an operator which
// of those it was looking at, and the repair differs - a decision, or a correction.
//
// The audit half is asserted here too, because an operator opening withdrawals with no record of who
// opened them is the same defect as a row nobody can read back: the write has to leave the actor on
// the trail the audit page already reads, and a press that changes nothing must not leave a row that
// claims somebody flipped a switch they did not.
// The transaction handle is a separate object on purpose: the setting and its audit row have to be
// written through the SAME client, so a case can assert the settings write went to the handle and not
// to the outer client. Moving that write outside the transaction is the mutation this catches.
const tx = {
  site_config: { update: jest.fn(async (_args?: any) => ({})), create: jest.fn(async (_args?: any) => ({})) },
  audit_logs: { create: jest.fn(async (_args?: any) => ({ id: "audit_1" })) },
};

/** The row the controller wrote through the transaction handle, as the insert was handed it. */
const auditRowWritten = () => {
  const call = tx.audit_logs.create.mock.calls[0];
  if (!call) throw new Error("no audit row was written through the transaction");
  return (call[0] as any).data;
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    site_config: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    audit_logs: { findFirst: jest.fn(async () => null), create: jest.fn() },
    users: { findUnique: jest.fn(async () => null) },
    $transaction: jest.fn(),
  },
}));
// The entry builder and the metadata filter are the real ones - the row's shape is half of what this
// file is for - and only the log stream's copy is stubbed, so nothing reaches the network.
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => {
  const actual = jest.requireActual("../../apps/admin-service/src/utils/admin-audit");
  return { ...actual, sendAdminAuditCopy: jest.fn(async () => undefined) };
});

import prisma from "@packages/libs/prisma";
import { sendAdminAuditCopy } from "../../apps/admin-service/src/utils/admin-audit";
import {
  getWithdrawalsOpen,
  updateWithdrawalsOpen,
} from "../../apps/admin-service/src/controllers/admin/withdrawals-open";

const db = prisma as any;
const auditCopy = sendAdminAuditCopy as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  db.audit_logs.findFirst.mockResolvedValue(null);
  db.users.findUnique.mockResolvedValue(null);
  db.$transaction.mockImplementation(async (cb: any) => cb(tx));
  tx.site_config.update.mockResolvedValue({});
  tx.site_config.create.mockResolvedValue({});
  tx.audit_logs.create.mockResolvedValue({ id: "audit_1" });
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const get = async (stored: unknown) => {
  db.site_config.findFirst.mockResolvedValueOnce({ withdrawalsOpen: stored });
  const res = makeRes();
  await getWithdrawalsOpen({} as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

const patch = async (raw: unknown, stored: unknown = null, configId: string | null = "cfg_1") => {
  db.site_config.findFirst.mockResolvedValueOnce(
    configId === null ? null : { id: configId, withdrawalsOpen: stored },
  );
  const res = makeRes();
  const next = jest.fn();
  await updateWithdrawalsOpen({ body: { open: raw }, user: { id: "admin_1" } } as any, res, next);
  return {
    body: res.json.mock.calls[0]?.[0],
    status: res.status.mock.calls[0]?.[0],
    next,
  };
};

describe("reading the switch", () => {
  it("says nobody has opened it, and that it is closed", async () => {
    const body = await get(null);
    expect(body).toMatchObject({ open: false, state: "never-set", storedValue: null });
  });

  it("says an admin closed it", async () => {
    const body = await get(false);
    expect(body).toMatchObject({ open: false, state: "closed" });
  });

  it("says an admin opened it", async () => {
    const body = await get(true);
    expect(body).toMatchObject({ open: true, state: "open" });
  });

  it("names a stored value it cannot read instead of claiming nobody set one", async () => {
    const body = await get("true");
    expect(body).toMatchObject({ open: false, state: "unreadable", storedValue: "true" });
  });

  it("carries who made the last change and when, read off the audit trail", async () => {
    // The trail is the record; this read is only what lets the screen show it. A row with an id this
    // database no longer has still names the id, because "an account that no longer exists" is a
    // fact about the trail and not a reason to print nothing.
    db.audit_logs.findFirst.mockResolvedValueOnce({
      actorId: "admin_7",
      createdAt: new Date("2026-12-31T22:05:00Z"),
      metadata: { openTo: true, wasSet: false, openFrom: false },
    });
    db.users.findUnique.mockResolvedValueOnce({ name: "Zeyad" });
    const body = await get(true);
    expect(body.lastFlip).toMatchObject({
      actorId: "admin_7",
      actorName: "Zeyad",
      openTo: true,
      at: "2026-12-31T22:05:00.000Z",
    });
    expect(db.audit_logs.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { action: "settings.withdrawals_open" } }),
    );
  });
});

describe("writing the switch", () => {
  it("opens it, records who and what it was before, and answers the new state", async () => {
    const { body, status } = await patch(true, false);
    expect(status).toBe(200);
    expect(body).toMatchObject({ open: true, state: "open", unchanged: false });
    // Through the transaction handle, never the outer client: the setting and the row that names
    // the person who moved it are one write.
    expect(tx.site_config.update).toHaveBeenCalledWith({
      where: { id: "cfg_1" },
      data: { withdrawalsOpen: true },
    });
    expect(db.site_config.update).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.audit_logs.create).toHaveBeenCalledTimes(1);
    const row = auditRowWritten();
    expect(row).toMatchObject({
      actorType: "admin",
      actorId: "admin_1",
      action: "settings.withdrawals_open",
      targetType: "settings",
      targetId: "cfg_1",
    });
    // `wasSet` is what separates "closed" from "never set" in the row: a null `openFrom` is dropped
    // by the metadata filter, so without it the two would look alike in the trail.
    expect(row.metadata).toEqual({ openFrom: false, wasSet: true, openTo: true });
    // The stream's copy runs after the commit, with the same facts.
    expect(auditCopy).toHaveBeenCalledTimes(1);
    expect(auditCopy.mock.calls[0][2]).toMatchObject({ type: "settings", id: "cfg_1" });
    expect(auditCopy.mock.calls[0][3]).toEqual({ openFrom: false, wasSet: true, openTo: true });
  });

  it("records that the door had never been set, not that it was closed", async () => {
    await patch(true, null);
    expect(auditRowWritten().metadata).toEqual({
      openFrom: false,
      wasSet: false,
      openTo: true,
    });
  });

  it("creates the settings row on a database that has none rather than answering 500", async () => {
    const { body, status } = await patch(true, null, null);
    expect(status).toBe(200);
    expect(body.state).toBe("open");
    expect(tx.site_config.create).toHaveBeenCalledWith({
      data: { categories: [], subCategories: {}, withdrawalsOpen: true },
    });
    expect(db.site_config.create).not.toHaveBeenCalled();
  });

  it("writes nothing and records nothing when the press changes nothing", async () => {
    const { body, status } = await patch(true, true);
    expect(status).toBe(200);
    expect(body).toMatchObject({ open: true, unchanged: true });
    expect(body.message).toContain("already open");
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.site_config.update).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).not.toHaveBeenCalled();
    expect(auditCopy).not.toHaveBeenCalled();
  });

  it("repairs a row it cannot read, and records that as a change", async () => {
    // The stored value is compared, not the state: setting the boolean the screen was already
    // showing over a string is the correction an operator most needs a row for.
    const { body } = await patch(true, "true");
    expect(body).toMatchObject({ open: true, unchanged: false });
    expect(tx.site_config.update).toHaveBeenCalled();
    expect(tx.audit_logs.create).toHaveBeenCalledTimes(1);
  });

  it("refuses anything that is not a yes or a no", async () => {
    // The four spellings the environment variable accepted are exactly what this refuses: a form
    // that posts "yes" is guessing at the one setting whose misreading pays money out.
    for (const raw of ["yes", "", "1", null, undefined, 0, {}]) {
      const { status, body } = await patch(raw);
      expect(status).toBe(400);
      expect(body.success).toBe(false);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.audit_logs.create).not.toHaveBeenCalled();
  });

  it("does not move the switch when the trail cannot be written", async () => {
    // The whole reason the two writes share a transaction: a door opened with nobody's name on it is
    // the defect the trail exists to prevent. The insert throws, the transaction rejects, the flip is
    // rolled back, and the operator is told nothing was saved rather than reading a 200 over a door
    // that moved.
    tx.audit_logs.create.mockRejectedValueOnce(new Error("audit collection unavailable"));
    const { status, body, next } = await patch(true, false);
    expect(status).toBe(503);
    expect(body.success).toBe(false);
    expect(body.message).toContain("was not changed");
    // The settings write went to the handle inside the transaction, and the outer client was never
    // used - which is what makes the rollback real rather than a sentence.
    expect(tx.site_config.update).toHaveBeenCalledTimes(1);
    expect(db.site_config.update).not.toHaveBeenCalled();
    // No copy is sent for a flip the record does not have.
    expect(auditCopy).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
