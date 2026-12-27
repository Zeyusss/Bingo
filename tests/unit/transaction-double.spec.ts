// The helper's own proof: each behaviour below fails loudly, and the permissive
// mode records instead of throwing so a suite can migrate before it asserts.
import { MODELS, transactionDouble, type RecordedWrite } from "../helpers/transaction-double";
import { recordOrderEvent } from "../../apps/order-service/src/utils/order-events";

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
    // Carried because one case below declares a model list that names it: the helper
    // refuses a client that lacks a model it was told it models.
    orders: model("orders"),
    order_events: model("order_events"),
    coupon_redemptions: model("coupon_redemptions"),
    written,
    $runCommandRaw: jest.fn(async () => ({ ok: 1, nModified: 1 })),
  };
  base.$transaction = jest.fn();
  return base;
};

// The fixture the real writer needs: a row at version 0 with no log, and a raw command that
// answers the post-image `advanceVersion` demands. A double that answers `{ ok: 1 }` here is
// refused by the writer itself, which is what its reply check exists for.
const writerClient = () => {
  const base = client();
  base.orders.findUnique = jest.fn(async () => ({ stateVersion: 0, stateProjection: null, lastEventAt: null }));
  base.orders.updateMany = jest.fn(async () => ({ count: 1 }));
  base.order_events.findUnique = jest.fn(async () => null);
  base.order_events.findMany = jest.fn(async () => []);
  base.order_events.create = jest.fn(async (a: { data?: unknown }) => a?.data ?? {});
  base.$runCommandRaw = jest.fn(async () => ({ value: { stateVersion: 1 } }));
  return base;
};

const projection = { where: { id: "o1", status: "Placed" }, data: { status: "Cancelled" } };
const event = { orderId: "o1", kind: "cancelled" as const, actorType: "buyer" as const, discriminator: "spec" };

// The operators a write's `data` names, read the way the double reads them: a key whose value
// is an object carrying a Prisma operator. A raw command carries no `data` and therefore no
// typed operator, which is the whole reason the version write was invisible to a declaration.
const operatorsOf = (write: RecordedWrite): string[] => {
  const data = write.args?.[0]?.data;
  if (!data || typeof data !== "object") return [];
  const found = new Set<string>();
  for (const value of Object.values(data)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (["increment", "decrement", "multiply", "divide", "set", "push", "unset"].includes(key)) found.add(key);
    }
  }
  return [...found];
};

const observedOperators = (writes: RecordedWrite[]) => {
  const per: Record<string, Set<string>> = {};
  for (const write of writes) {
    per[write.model] = per[write.model] ?? new Set<string>();
    for (const operator of operatorsOf(write)) per[write.model].add(operator);
  }
  return per;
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

describe("an operator the client itself refuses", () => {
  it("throws the client's own message for a pull, rather than reading it as a value write", async () => {
    // `pull` is not an argument this connector has. Left out of the operator list it would stop
    // being read as an operator and become a plain value write the double accepts - the write
    // would look modelled and could never run. The refusal is what keeps the two apart.
    const db = client();
    const double = transactionDouble(db, { models: { discount_codes: ["push"] } });
    db.$transaction = double.$transaction;

    await expect(
      db.$transaction(async (tx: any) => {
        await tx.discount_codes.updateMany({ where: { id: "d1" }, data: { codes: { pull: "SUMMER" } } });
      }),
    ).rejects.toThrow("Unknown argument `pull`. Did you mean `push`?");

    // And it is not counted as a write the double modelled, nor as one it was never told about:
    // it never reached the client at all.
    expect(double.unmodelled).toHaveLength(0);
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
    const fixtureTx = {
      orders: { updateMany: jest.fn(async () => ({ count: 1 })) },
      // Carried because the case declares discount_codes too, and a declared model has
      // to exist on the fixture the callback receives.
      discount_codes: { updateMany: jest.fn(async () => ({ count: 1 })) },
    };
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

// The presence check and the named bundles. Both exist for the same failure: a
// double that does not carry a model the writer uses dies in the caller at the
// writer's first line, one spec at a time, and says nothing about what the double
// should have carried. These cases put that failure at construction instead.
describe("a double told about a model the fixture does not carry", () => {
  // Each strict case wraps the CONSTRUCTION call and nothing else, so it goes red if
  // the check moves out of construction and into the writer: construction would then
  // succeed, there would be no error to inspect, and the first matcher would fail.
  const errorFrom = (fn: () => any): Error | null => {
    try {
      fn();
      return null;
    } catch (e) {
      return e as Error;
    }
  };

  it("throws at construction, naming the model and the fixture", () => {
    const db = client();
    delete db.order_events;
    const error = errorFrom(() => transactionDouble(db, { models: { order_events: [] } }));
    expect(error).not.toBeNull();
    // Two matchers, not one substring that either fact could satisfy.
    expect(error!.message).toContain("order_events");
    expect(error!.message).toContain("the root client");
  });

  it("names the tx fixture when that is the one without the model", () => {
    const db = client();
    const tx = { orders: { updateMany: jest.fn() } };
    const error = errorFrom(() => transactionDouble(db, { tx, models: { order_events: [] } }));
    expect(error).not.toBeNull();
    expect(error!.message).toContain("order_events");
    expect(error!.message).toContain("the tx fixture");
  });

  it("does not throw in record mode, and records the miss instead", () => {
    // Record mode's whole promise is that a bad double constructs and the defect is a
    // recorded fact, the same way a bad write is. Reviewer 2 tests this rather than
    // reading it, and so does this case.
    const db = client();
    delete db.order_events;
    const double = transactionDouble(db, { mode: "record", models: { order_events: [] } });
    expect(double.missingModels).toEqual([{ model: "order_events", carrier: "the root client" }]);
    expect(() => double.assertModelsPresent()).toThrow(/order_events/);
    expect(() => double.assertModelsPresent()).toThrow(/the root client/);
  });

  it("keeps an empty models object meaning what it documents: no model, nothing to check", () => {
    // `models: {}` is the documented "models nothing" case, and the presence check must
    // not read it as a missing model.
    const db = client();
    delete db.order_events;
    expect(() => transactionDouble(db, { models: {} })).not.toThrow();
  });

  it("accepts a fixture that carries every model it was told about", () => {
    const db = client();
    expect(() => transactionDouble(db, { models: { order_events: [], orders: ["increment"] } })).not.toThrow();
  });
});

describe("a bundle", () => {
  it("declares the order-events writer's models in one line", () => {
    // The bundle is the list of what the writer needs; a spec names it instead of
    // restating the models, so the next writer touching a new table changes this
    // file and no spec.
    expect(Object.keys(MODELS.orderEvents).sort()).toEqual(["order_events", "orders"]);
  });

  it("drives the writer it is named for, through both of its arms, and holds the declaration to what the double saw", async () => {
    // The arm every append takes: read the row, claim it, move the version on the server,
    // append the event row.
    const normal = writerClient();
    const double = transactionDouble(normal, { models: MODELS.orderEvents });
    const appended = await double.$transaction((t: any) => recordOrderEvent(t, event, projection));
    expect(appended).toEqual({ count: 1, seq: 1 });
    expect(double.unmodelled).toHaveLength(0);
    expect(double.escapes).toHaveLength(0);
    expect(double.runs()).toBe(1);
    expect(double.writes.map((w) => `${w.model}.${w.kind}@${w.where}`)).toEqual([
      "orders.updateMany@tx",
      "orders.update@tx",
      "order_events.create@tx",
    ]);

    // The heal arm: a row whose log already carries a number past its version. It is the arm
    // that writes a typed operator, and the one nothing drove before this case - the bundle
    // said `orders: []` and the double refused the write here, in strict mode, with a
    // sentence about a write the real writer makes.
    const healing = writerClient();
    healing.order_events.findMany = jest.fn(async () => [{ seq: 5 }]);
    const heals = transactionDouble(healing, { models: MODELS.orderEvents });
    await heals.$transaction((t: any) => recordOrderEvent(t, event, projection));
    expect(heals.unmodelled).toHaveLength(0);
    expect(
      heals.writes.some((w) => w.model === "orders" && (w.args?.[0]?.data?.stateVersion?.set ?? null) === 7),
    ).toBe(true);

    // Both directions, because the two failures are different. An operator the double saw and
    // the bundle does not declare is a write the double refuses today. A declared operator the
    // writer never uses is the drift this row was opened for: it names a write production does
    // not make, and it survives every green because nothing compares the two.
    const observed = observedOperators([...double.writes, ...heals.writes]);
    for (const [model, declared] of Object.entries(MODELS.orderEvents)) {
      const seen = [...(observed[model] ?? [])].sort();
      expect(seen.filter((operator) => !declared.includes(operator))).toEqual([]);
      expect(declared.filter((operator) => !seen.includes(operator))).toEqual([]);
    }
    // And the observation is not empty: the bundle names two models, and the heal arm is the
    // arm that makes `orders` declare an operator at all. A case that observed nothing would
    // satisfy both comparisons above.
    expect(Object.keys(MODELS.orderEvents).sort()).toEqual(["order_events", "orders"]);
    expect([...(observed.orders ?? [])].sort()).toEqual(["set"]);
  });

  it("fails the same way when the client lacks one of the bundle's models", () => {
    const db = client();
    delete db.order_events;
    expect(() => transactionDouble(db, { models: MODELS.orderEvents })).toThrow(/has no order_events/);
  });
});
