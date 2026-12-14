# Test doubles in this repo

Two helpers, one rule. Read this before writing a fake into a spec.

## The rule

A double may **answer** a call only when the code's behaviour does not depend on what it
was asked. It must **read** the argument when any of these depends on it:

- which branch the code takes (`if (row.refundStatus === "pending")`),
- a count (`const { count } = await tx.orders.updateMany({ where: ... })`),
- a projection (`select: { id: true, status: true }`),
- the shape of the answer (`row.manualReason` only exists when the select asks for it),
- or whether the call throws at all (an unknown field, a missing required row).

If you cannot say which of those the call feeds, read the argument. Answering is the
exception, and it is only safe for values the code never inspects.

**A count is not a finding until the instrument is told what it is counting.** Counting
`.mock.calls` in a spec counts calls, not read assertions: one money-path spec measured 67
of them and had exactly one assertion on a read, the rest being writes and side effects,
which is what a money-path spec should assert. Before quoting a number as evidence, count
the thing the number is supposed to be evidence about.

**A case may tell the double to fail a write. It may never tell it what a write returns.**
`db.failNext("orders", "update", new Error("write conflict"))` queues one failure, and the
next matching call throws before it touches a row, so the caller's error path runs against
real state. That is fault injection and it is legitimate: a write fails in production for
reasons a row store cannot reproduce, and the code has a branch for it. Deciding the answer
to a call is the thing this file exists to stop, and a failure is not an answer. The optional
fourth argument narrows which call fails, by its arguments, so a case can fail the stamp and
not the claim before it.

**The test of the rule, and the reason to bother:** the case must fail when the thing
being faked changes shape. Delete a field from the schema, drop `$transaction` from the
handle, rename a status, and the case has to go red. A case that stays green through all
of that is not testing the code; it is testing the fake's answer.

### The layer above the double: replace the narrowest thing

A double decides what one call answers. A `jest.mock` decides which module the code under
test even loads, and a mock that replaces a whole module and then asserts against its own
replacement is the same mistake one layer up: the spec proves the mock, not the code.
Replace the export that has to be replaced and leave the rest of the module real.

```ts
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  return { ...actual, syncSellerLedgerQuietly: jest.fn(async () => {}) };
});
```

Whatever stays real that the code starts to call now runs against the row store, so it
throws instead of handing back a default no case chose. `guarded-write-counts` replaced four
modules whole; narrowed to the eleven exports it actually drives, all 21 cases stay green and
nine exports stop being answered for - three ledger readers named nowhere in the spec or the
code under test, the ledger delay and select, `syncSellerLedgerForOrder`, `RESERVATION_MS`,
and the two error classes. That they were never consulted is exactly why removing them
changes nothing, and why the narrowing is worth doing: the next case that strays into one now
fails instead of reading a zero. Where narrowing is not possible the reason goes in the
spec's header: either the module is another suite's subject (the shared order controller), or
the route reaches into something it should have been handed.

## The four defects this rule was written from

All four shipped past green suites in one morning. Each is a fake answering where it
should have read:

| defect | what the fake did | what would have caught it |
| --- | --- | --- |
| a page gate keyed on "state exists" showed a buyer Cancelled with no refund line on a paid order | returned whatever state the test handed it | a seeded row whose state the code has to read |
| a `select` naming a field the model does not have killed the whole refund sweep on its first call | ignored the `select` | `prismaDouble`, which refuses an unknown field in a `select` |
| a projection read a field the real `select` never asks for | returned the row it was given | `prismaDouble`, which projects |
| a declared return type omitted `manualReason`, and the type error at the call site was invisible | answered whatever the test handed it | the real return type, and a fake built from it rather than from the test's wish |

## `tests/helpers/prisma-double.ts`

A Prisma-shaped double. It reads its argument and answers from rows.

```ts
import { prismaDouble } from "../helpers/prisma-double";

const db = prismaDouble(
  { orders: ["id", "total", "status", "refundStatus"], order_events: ["id", "orderId", "seq"] },
  { orders: [{ id: "o1", total: 500, status: "Cancelled", refundStatus: "pending" }] },
  { transaction: true },            // false gives a handle with no $transaction at all
);
```

- Unknown field in `where` / `select` / `orderBy` / `data` throws, **with Prisma's own
  wording** (`Unknown field \`currency\` for select statement on model \`orders\`.`), and
  deliberately so. A double that silently accepts a field the model does not have is
  defect 2 wearing a helper's clothes: the query works here, throws in production, and the
  suite stays green. If a spec is awkward because the double refuses a field, the answer is
  that the field does not exist - not a permissive mode. There is no permissive mode, and
  adding one would remove the only property that makes this helper worth using.
- `select` projects: a field it did not name is absent, not present-but-undefined.
- `updateMany` returns the count of rows its `where` actually matched, and changes them.
- `journal` is ordered: `begin`, `orders.updateMany@tx`, `end`, or `orders.findMany@root`
  when the handle has no `$transaction`. Assert it to prove which branch the code took.
- On an error path, three different things prove three different things, and they are easy to
  swap: **the rejection proves the throw**, **the journal proves which branch ran**, and **the
  row state proves what landed**. The rejection is the only one that proves the code threw - a
  row that did not change does not, because a path that never ran leaves it untouched too. And
  the journal cannot prove the absence of a write, because `prisma-double.ts` journals a queued
  failure before it throws.
- Rows keep their types: a seeded `Date` comes back a `Date`, not a string. A JSON round
  trip through the double made `row.deliveredAt.getTime()` throw for a reason production
  never has, and the case then fails on the instrument instead of on the behaviour.
- `failNext(model, op, error?, when?)` throws the next matching write before it lands.
- A `where` list (`AND: [...]`, `OR: [...]`) is a list of clauses, recursed into. Reading
  its index as a field name refuses every compound where, which is the shape every guarded
  count has.

**What the double refuses, and why that is the point.** Any filter operator it does not
evaluate - `has`, `hasSome`, `search` - throws instead of matching, and so does every relation
operator (`some`, `every`, `none`, `is`, `isNot`). A double that ignored them would match
every row for a condition nothing checked, which is the defect this helper exists to remove
wearing the opposite face: the old fake answered whatever the test handed it, and this one
would answer yes to a query it never evaluated, while looking like Prisma. `NOT` is
evaluated, not skipped, and so are `contains`, `startsWith` and `endsWith`, with
`mode: "insensitive"` folding case.

A filter on a relation field - `user: { name: { contains: "buyer" } }` - is answered against
the related row the seed carries under that name, which is the shape a nested select returns.
When the seeded row carries no such row, the double throws rather than guessing. It never
joins: a relation the seed does not carry is absent, not fetched.

Query arguments are held to the same rule. `orderBy`, `take` and `skip` are evaluated, in
Prisma's order: the offset first, then the limit. `cursor` and `distinct` are not
implemented, so a call that asks for either throws instead of answering the rows a real
client would have started from or de-duplicated, and so does `skip` on `findFirst` or
`count`, where an offset would change an answer this double gives as one row or one number.
Answering those would be the same lie one level up - a paging spec green on a read that never
paged - and a document that promises more than the code does is the defect this file is
written against.

**Two stated limits.** A nested `select` is applied to the related row the seed carries, so a
field it does not name is absent from the answer; a nested field is still checked against
every field any declared model has, not against the related model's own list, because the
schema does not declare relations, so a nested field that exists on some other model passes
the check. And the double does not resolve relations itself: a suite that needs a relation
read has to seed the shape the row carries, and test the join against a real database or the
service that owns it.

### The bar for migrating a case onto it

**A migration where every case stays green has proved nothing.** That is the bar, and it is
per case rather than per suite: each migrated case has to redden for its own reason. For a
path that opens a transaction, the reason is the handle losing `$transaction`. For a path
that never opens one - the notification sweep, the receipt reminder - requiring that would be
requiring the wrong thing; the reason there is the row state that decides the answer, so move
the row (seed it moved, or move it at the point the code reads it) and the verdict has to move
with it. Measured, not asserted: run the case both ways and watch it go red. `prisma-double.spec.ts` pins the
pattern: the same journal assertion passes against `{ transaction: true }` and must throw
against `{ transaction: false }`. A migration where every case stays green has moved code
and proved nothing.

## `tests/helpers/transaction-double.ts`

The escape detector, for suites whose question is "did this write land inside the
transaction". It hands the callback a client of its own, records any write that reaches
the root client while a transaction is open, and can refuse a write on a model it was
never told it models (`models`, or a bundle from `MODELS`). `mode: "record"` records
those facts instead of throwing, which is how a suite migrates in one commit and asserts
in the next.

## Using both

They compose. When a suite needs both Prisma-shaped answers and escape detection, build
the Prisma double first and hand its root client in as `transaction-double`'s `client`:
the escape detector watches the client, the Prisma double decides the answers.

## What neither helper does

Neither watches reads for escapes, and neither models relations or the query planner.
`prisma-double` does not throw on a root write during a transaction (that is
`transaction-double`'s job) and `transaction-double` does not know what a row is. If a
suite needs something neither does, say so in the spec's header rather than growing a
third private fake in the file.
