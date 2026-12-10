// The helper's own proof: each behaviour below fails loudly, and the permissive
// mode records instead of throwing so a suite can migrate before it asserts.
import { transactionDouble } from "../helpers/transaction-double";

const client = () => {
  const written: string[] = [];
  const model = (name: string) => ({
    updateMany: jest.fn(async () => {
      written.push(name);
      return { count: 1 };
    }),
    create: jest.fn(async () => {
      written.push(name);
      return { id: "x" };
    }),
    findMany: jest.fn(async () => []),
  });
  const base: any = {
    discount_codes: model("discount_codes"),
    coupon_redemptions: model("coupon_redemptions"),
    written,
    $runCommandRaw: jest.fn(async () => ({ ok: 1, nModified: 1 })),
  };
  base.$transaction = jest.fn();
  return base;
};

describe("a write that escapes the transaction", () => {
  it("throws at the root client instead of quietly committing beside the transaction", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });
    db.$transaction = double.$transaction;

    await db.$transaction(async (tx: any) => {
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });
      // The defect: a write on the client that was not the callback's.
      await double.root.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: 1 } });
    }).catch((error: any) => {
      expect(String(error.message)).toContain("a write escaped the transaction");
    });

    expect(double.escapes).toHaveLength(1);
  });

  it("records the escape and leaves the verdict alone in record mode", async () => {
    const db = client();
    const double = transactionDouble(db, { mode: "record", models: { discount_codes: ["increment"] } });
    db.$transaction = double.$transaction;

    await db.$transaction(async (tx: any) => {
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });
      await double.root.discount_codes.create({ data: { id: "r1" } });
    });

    expect(double.escapes).toHaveLength(1);
    expect(double.writes).toHaveLength(2);
    expect(() => double.assertNoEscapes()).toThrow("escaped the transaction");
  });
});

describe("a write the double was never told it models", () => {
  it("throws when the data names an operator the model does not declare", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });
    db.$transaction = double.$transaction;

    await expect(
      db.$transaction(async (tx: any) => {
        // The defect that cost us the most: a $set answered by a fake that only ever
        // learned $inc, so the write under test was never modelled at all.
        await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { $set: 3 } } });
      }),
    ).rejects.toThrow("the double was asked to model a write it was never told about");

    expect(double.unmodelled).toHaveLength(1);
  });

  it("passes when the operator is declared, and when the data is a plain assignment", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment", "$set"] } });
    db.$transaction = double.$transaction;

    await db.$transaction(async (tx: any) => {
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { $set: 3 } } });
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { public_name: "plain" } });
    });

    expect(double.unmodelled).toHaveLength(0);
    expect(double.writes).toHaveLength(3);
  });
});

describe("a callback that never runs", () => {
  it("fails when the double records the callback and returns without invoking it", async () => {
    const db = client();
    const double = transactionDouble(db, { models: {} });
    // The eight-suite defect: the callback is captured and never called.
    db.$transaction = jest.fn(async (_fn: any) => []);

    await db.$transaction(async () => undefined);

    expect(double.runs()).toBe(0);
    expect(() => double.assertTransactionRan()).toThrow("the transaction callback never ran");
  });

  it("counts the runs when the helper's own $transaction is used", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });

    await double.$transaction(async (tx: any) => {
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });
    });

    expect(double.runs()).toBe(1);
    expect(() => double.assertTransactionRan()).not.toThrow();
  });
});

// The three ways this helper's own first attempt failed, each pinned so it cannot
// come back silently. They are the same failure as the family it exists to catch: an
// instrument that reports nothing while the thing it watches is happening.
describe("the wiring that makes the double able to see anything", () => {
  it("executes the batch form instead of dropping it", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });
    const ran: string[] = [];

    const operations = [
      Promise.resolve().then(() => ran.push("sellers.update")),
      Promise.resolve().then(() => ran.push("shops.update")),
    ];
    const result = await double.$transaction(operations);

    // The defect: `(ops) => { record(ops); return [] }` recorded the operations and
    // ran none of them, so the whole transaction body was never executed.
    expect(ran).toEqual(["sellers.update", "shops.update"]);
    expect(result).toHaveLength(2);
    expect(double.runs()).toBe(1);
  });

  it("sees a write made through the root proxy, which is what the module must export", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });

    // This is the wiring: jest.mock's default export has to be double.root, or the
    // product code writes to the plain client object and the double reports zero
    // writes while the writes are happening.
    await double.root.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });

    expect(double.writes).toHaveLength(1);
    expect(double.writes[0]).toMatchObject({ where: "root", model: "discount_codes", kind: "updateMany" });
    // And the plain client underneath still records nothing itself, which is the trap.
    expect(db.written).toEqual(["discount_codes"]);
  });

  it("forgets what it recorded between cases", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });

    await double.$transaction(async (tx: any) => {
      await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });
    });
    expect(double.writes).toHaveLength(1);

    double.reset();

    // Without reset the arrays accumulate across cases and a later case reads writes
    // an earlier one made - which is how a migration looks green for the wrong reason.
    expect(double.writes).toHaveLength(0);
    expect(double.runs()).toBe(0);
  });
});

describe("the handle a spec configures", () => {
  it("keeps mockResolvedValue and mock.calls on a write, through the proxy", async () => {
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["increment"] } });
    // The spec configures the write the same way it always did. If the proxy handed
    // back a bare wrapper, this line is a TypeError and every migrated suite that
    // stubs a write breaks - which is how a migration looks like a product bug.
    double.root.discount_codes.updateMany.mockResolvedValue({ count: 0 });

    await double.root.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });

    expect(double.root.discount_codes.updateMany).toHaveBeenCalledTimes(1);
    expect(double.root.discount_codes.updateMany.mock.calls[0][0]).toEqual({
      where: { id: "d1" },
      data: { usedCount: { increment: 1 } },
    });
    // And the answer the spec stubbed is the answer the code gets.
    await expect(
      double.root.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } }),
    ).resolves.toEqual({ count: 0 });
  });
});

describe("a suite that already has its own tx fixture", () => {
  it("hands the callback that fixture, and still refuses a write that lands on the root client", async () => {
    const root = client();
    const fixtureTx = { orders: { updateMany: jest.fn(async () => ({ count: 1 })) } };
    const double = transactionDouble(root, { tx: fixtureTx, models: { orders: ["decrement"], discount_codes: ["increment"] } });

    await double.$transaction(async (t: any) => {
      await t.orders.updateMany({ where: { id: "o1" }, data: { refundedMinor: { decrement: 1 } } });
    });

    // The spec's own fixture is what the callback wrote through, so its assertions still
    // see the call - the helper did not replace it with a client of its own making.
    expect(fixtureTx.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(double.runs()).toBe(1);

    // And a write that reaches the root client while that transaction is open is the
    // escape the suite could not see before, whichever fixture it asserts on.
    await expect(
      double.$transaction(async () => {
        await double.root.discount_codes.updateMany({ where: { id: "d1" }, data: { usedCount: { increment: 1 } } });
      }),
    ).rejects.toThrow(/escaped the transaction/);
    expect(double.escapes.length).toBe(1);
  });
});

// The double cannot object to being replaced: a spec that re-answers `$transaction` after
// the wiring puts the callback back on a client of its own choosing and the escape check
// watches nothing. That is a source-level fact, so it is checked at the source. One
// re-answer per migrated file is allowed when it is declared here with its reason; a new
// one fails this test instead of quietly entering the class.
import fs from "fs";
import path from "path";

describe("a migrated spec file", () => {
  const MIGRATED = [
    "reopen-refusal-settled-figure.spec.ts",
    "help-request-seller-notified.spec.ts",
    "row-1378-settled-partial-reopen.spec.ts",
    "help-request-answer.spec.ts",
    "seller-retirement.spec.ts",
    "stripe-webhook-lost-claim.spec.ts",
    "cod-case-walk.spec.ts",
  ];
  // Two files that were wired in this batch are deliberately not here, and the omission is
  // declared rather than silent. withdrawal-request.spec.ts drives commitWithdrawalRequest
  // with a client it builds in the test; reconciliation-audit-atomicity.spec.ts re-answers
  // $transaction per case with its own rollback wrapper. Neither transaction ever reaches
  // the module's double, so the double was decorative in both and the afterAll guard was
  // the only thing that noticed, by failing on them. Both keep their base version until
  // their transaction cases are re-pointed at the module client, which changes what those
  // assertions measure and does not belong in a wiring batch.
  const RE_ANSWER = /\$transaction.*(mockImplementation|mockResolvedValue|mockRejectedValue|=\s*jest\.fn|:\s*jest\.fn|=\s*async|=\s*\(|jest\.fn\()/;
  const EXCEPTIONS: Record<string, { count: number; reason: string }> = {
    "row-1378-settled-partial-reopen.spec.ts": {
      count: 1,
      reason: "the file's own rollback wrapper; its body calls the double's transaction, so the escape check still runs inside it",
    },
    "help-request-answer.spec.ts": {
      count: 5,
      reason: "per-case begin/commit wrappers that call the double's tx directly to record ordering; the default implementation stays the double's",
    },
    "cod-case-walk.spec.ts": {
      count: 1,
      reason: "the file's own rollback wrapper; its body calls the double's transaction, so the escape check still runs inside it",
    },
  };

  it.each(MIGRATED)("%s re-answers $transaction only where it is declared", (file) => {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    const hits = source
      .split("\n")
      .filter((line) => RE_ANSWER.test(line) && !line.includes("double.$transaction"));
    const declared = EXCEPTIONS[file]?.count ?? 0;
    expect({ file, reAnswers: hits.length }).toEqual({ file, reAnswers: declared });
  });
});
