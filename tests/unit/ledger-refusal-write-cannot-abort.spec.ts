// A refusal row written with `create` can abort the caller's transaction, and the damage is not the
// 500.
//
// Inside a MongoDB transaction a duplicate key aborts the transaction server-side even though the
// client catches the error, so the caller's next statement fails with P2028 "Transaction ... has been
// aborted". The refusal writer catches the duplicate - which keeps the process alive and lets the
// abort through. Measured on 2027-01-01: the closed-dispute arm writes one refusal per dispute row it
// reads, so a second event on the same order re-planned a key that was already committed, duplicated
// it, and the opening's transaction died on the read that followed. The order was never stamped
// `disputed`, so the shipping guard never blocked an order whose payment the bank had clawed back,
// and the loss was recorded nowhere.
//
// So the pin is on the shape of the write: an upsert on the row's own unique identity matches the
// existing row instead of inserting, and there is no duplicate-key error left to abort anything.
// A read-first does not close it - the window between a read and an insert is the one the ledger
// writer already documents over the earning credit.
//
// This is a source-shape case, and it is not the behaviour. Seven spec files drive this write through
// their own client doubles - chargeback-partial-payment-split, chargeback-per-dispute,
// chargeback-cap-claim, chargeback-destination-seller, seller-wallet-truth, seller-earning-not-restated
// and case-decision - and all 22 of their cases failed on this change while this pin stayed green,
// because a case that reads source text never runs the write. An earlier version of this comment said
// no fixture in the tree drives the refusal write; that was false, and it is the sentence that
// justified a shape pin where the tree already had the behaviour. What the pin is for is the revert
// and the index: the write is an upsert on the row's identity, and the schema still holds that
// identity unique, so a later "simplification" back to `create`, or a move of the key, reds here
// instead of inside somebody's transaction.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(
  join(__dirname, "../../apps/order-service/src/utils/seller-ledger-write.ts"),
  "utf8",
);
const schema = readFileSync(join(__dirname, "../../prisma/schema.prisma"), "utf8");

describe("the refusal writer", () => {
  it("writes through an upsert on the row's own identity, so a repeat cannot abort the transaction", () => {
    expect(source).toContain("ledger_refusals.upsert(");
    expect(source).toContain("where: { orderId_movementKey_reason: identity }");
  });

  it("never creates a refusal row, which is the write that can raise the duplicate", () => {
    // Not `not.toContain("create")` - the file writes other collections. This is the refusal one.
    expect(source).not.toContain("ledger_refusals.create(");
  });

  it("keeps the identity the upsert matches on unique in the schema", () => {
    // The upsert's where names `orderId_movementKey_reason`, which Prisma only offers for a declared
    // unique. Moving the key is a compile error rather than a silent duplicate, and this is the cheap
    // tripwire for it: it reds here, at the schema, instead of in a transaction that aborts on the
    // duplicate the key was supposed to prevent.
    expect(schema).toContain("@@unique([orderId, movementKey, reason])");
  });
});
