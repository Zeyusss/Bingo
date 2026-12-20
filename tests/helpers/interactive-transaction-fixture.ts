import type { Prisma, PrismaClient } from "@prisma/client";

// Test-only shape of the handle a Prisma interactive transaction callback receives.
//
// Production tells a transaction handle from a root client by reading
// Symbol.for("prisma.client.transaction.id"), which only the proxy Prisma builds for an
// interactive transaction callback carries. A fixture that models that callback has to hand
// its writer a handle carrying the same marker; a fixture that models the root client must
// not, or the distinction the production check exists to make disappears from the fixtures
// that are supposed to prove it.
//
// `asTransactionHandle` marks the fixture object the callback already receives, in place, so
// a spec that asserts on the identity of the handle it handed over keeps asserting on the
// same object. `transactionView` is for the fixtures that model a transaction by handing
// back the root object itself: it returns a distinct handle that reads through to the same
// fixture and leaves the root unmarked, which is the shape Prisma gives a callback.
const transactionId = Symbol.for("prisma.client.transaction.id");
const marker = "test-interactive-transaction";

/** Mark this fixture object as the handle an interactive transaction callback receives. */
export const asTransactionHandle = <T extends object>(tx: T): T => {
  Object.defineProperty(tx, transactionId, {
    value: marker,
    configurable: true,
    enumerable: false,
  });
  return tx;
};

/** A transaction-shaped handle over a fixture that also serves as its own root client. */
export const transactionView = <T extends object>(root: T): T =>
  new Proxy(root, {
    get(target, key, receiver) {
      if (key === transactionId) return marker;
      return Reflect.get(target, key, receiver);
    },
  });

/**
 * Stand a fixture in for the client a production signature now demands.
 *
 * This is a cast, and it says so: the object handed in is a partial client - the delegates and
 * methods one spec needed - and `Prisma.TransactionClient` is the full shape the production code
 * was typed against when the transaction handles stopped being `any`. The cast asserts the fixture
 * satisfies that shape. It is the single place that assertion is made, so a fixture that lacks a
 * delegate the code under test actually uses fails at runtime, on the property read, rather than at
 * the compiler - and that is the trade being taken deliberately: the compiler now checks the
 * production call sites, and the fixtures pay for it here instead of each of them growing a cast of
 * its own.
 *
 * The destination is not this function. `Pick<Prisma.TransactionClient, ...>` on each helper - the
 * delegates it really uses - would let the fixtures satisfy the type as they are, and that is a
 * design change per helper, filed on its own. Until then this is the honest interim, and
 * `tests/unit/transaction-client-fixture.spec.ts` pins the trade: a fixture missing a delegate the
 * code reads fails at the read.
 */
export const asTransactionClient = <T extends object>(tx: T): T & Prisma.TransactionClient =>
  tx as T & Prisma.TransactionClient;

/**
 * Stand a fixture in for the root client, the same trade `asTransactionClient` takes.
 *
 * A deps object or a helper that takes the whole client is typed `PrismaClient` now, and the specs
 * that drive it inject a double modelling the delegates that spec needed. This asserts the fixture
 * satisfies the shape, in one place, and returns `T & PrismaClient` so the spec keeps its own jest
 * mock types on the members it does model. A fixture missing a delegate the code reads fails at the
 * runtime read rather than here.
 */
export const asPrismaClient = <T extends object>(tx: T): T & PrismaClient =>
  tx as T & PrismaClient;
