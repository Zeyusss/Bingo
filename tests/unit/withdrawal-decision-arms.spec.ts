// The withdrawal decision's two answers, checked as types rather than described in a comment.
//
// The arm used to be `{ ok: true; status: 200 | 201; replay: boolean; create?: Record<string, unknown> }`:
// an open record, and optional. So the commit that writes a seller's payout row could be checked
// against nothing, and a 200 reaching it - a replay with no row to create - was representable. Both
// are the type's job, and the only way to hold a claim about a type is to make the compiler answer
// it: the two aliases below are true only while the 201 arm carries a required row and the 200 arm
// carries none, and the assignments stop compiling the moment that stops being so.
import type { WithdrawalDecision } from "../../apps/order-service/src/controllers/order/withdrawals";

type CreatedArm = Extract<WithdrawalDecision, { status: 201 }>;
type ReplayArm = Extract<WithdrawalDecision, { status: 200 }>;

/** True only while the created arm carries a row, and carries it as a required field. */
type CreatedArmCarriesARow = CreatedArm extends { create: infer Row }
  ? undefined extends Row
    ? false
    : true
  : false;

/** True only while the replay arm carries no row at all. */
type ReplayArmCarriesNoRow = ReplayArm extends { create: unknown } ? false : true;

describe("the withdrawal decision's arms", () => {
  it("carries a schema-typed row on the 201 arm and nothing on the 200", () => {
    const created: CreatedArmCarriesARow = true;
    const replay: ReplayArmCarriesNoRow = true;

    const row: CreatedArm = {
      ok: true,
      status: 201,
      replay: false,
      create: {
        shopId: "shop-1",
        sellerId: "seller-1",
        amountMinor: 1000,
        currency: "EGP",
        methodId: "method-1",
        methodType: "bank",
        methodIdentifierHash: "hash",
        methodMasked: "****1234",
        status: "pending",
        idempotencyKey: "key-1",
      },
    };
    const nothing: ReplayArm = { ok: true, status: 200, replay: true };

    expect([created, replay]).toEqual([true, true]);
    expect([row.status, nothing.status]).toEqual([201, 200]);
    // The row the commit is handed is the schema's create input, field for field: a decision that
    // built it as an open record could not be passed to a parameter typed this way.
    expect(row.create.amountMinor).toBe(1000);
  });
});
