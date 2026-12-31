// The allow-list that decides whether the buyer's failure paragraph is a second copy.
//
// The page prints "the automatic refund did not go through" under a refund line that
// says something else, and suppresses it when the fold's own line already says it. The
// list of states that suppress it is deliberately not "every state that carries a money
// fact": MONEY_FACT_STATE_LIST has no failure member, so a gate on that category
// suppressed the paragraph on every row whose payload carried a state, and a pending
// refund whose automatic attempt had failed lost the only sentence that said so.
//
// So the list is written one member at a time, and this spec is what keeps it honest.
// A member whose moneyState does not exist is a type error. A member whose state line
// does NOT say the failure is the bug above, one vocabulary change later - which is the
// case below. It passes vacuously while the list is empty, and it is meant to: the day
// someone adds a member, the state they added has to say the failure itself.
import {
  MONEY_STATES_THAT_SAY_THE_FAILURE,
  orderStatusView,
  type DerivedOrderState,
  type MoneyFactState,
} from "../../packages/utils/order-state";
import { refundLineFor } from "../../packages/utils/refund-copy";

const FAILED = refundLineFor("failed");

// A delivered, prepaid order: the headline the money line is added under when the fold
// did not already make the money the status line, which is the shape the page's
// paragraph renders beside.
const stateWith = (moneyState: MoneyFactState): DerivedOrderState => ({
  status: "Paid",
  deliveryStatus: "Delivered",
  // Required on the derived state, and false here is the truthful value: this order was never
  // cancelled, so its ending is not the log's.
  wasCancelled: false,
  moneyState,
  // The lifecycle state the fold decides for these two columns and no cancellation: a paid,
  // delivered order is confirmed. It is on the derived state because every reader takes it from
  // there now, and a literal without it is a state no fold in this tree produces.
  axis: "confirmed",
  headline: "delivered",
  paymentTerms: "prepaid",
  // Row 3371: the order's total as a placement event would state it. Null, not zero: this literal
  // describes an order whose total no event in it named, and the refund arm reads null as "nobody
  // can price this row" rather than as nothing owed.
  totalMinor: null,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  // No event in this literal's order ever named the figure, so the provenance says so rather than
  // claiming the log decided it: `none` is the third answer, not a missing one.
  refundedMinorSource: "none",
  // The commitment figure this cut added to the derived state. Null, not zero: this literal
  // describes an order whose commitment was never priced, and a zero here would say something
  // the fold did not decide.
  committedMinor: null,
  // A delivered order, so this is the truthful value rather than the falsy one: the
  // literal would typecheck with false and pass at runtime, which is the lie the field
  // exists to prevent.
  wasDelivered: true,
  // The mark's instant, for the same reason as the fields above it: a projection that does not
  // name every field the fold writes is refused, and the literal has to compile.
  unattributedAt: null,
  unknownKinds: [],
});

describe("the states that suppress the buyer's failure paragraph", () => {
  it("each one says the failure in its own words", () => {
    for (const moneyState of MONEY_STATES_THAT_SAY_THE_FAILURE) {
      const view = orderStatusView(stateWith(moneyState), {
        totalMajor: 500,
        refundMethod: "card",
      });
      const said = [view.sentence, ...view.lines];
      // Named in the assertion so a red one says which member broke it.
      expect({ moneyState, saysTheFailure: said.includes(FAILED) }).toEqual({
        moneyState,
        saysTheFailure: true,
      });
    }
  });

  it("is empty today, because no state's line is the failure sentence", () => {
    // The other direction of the same rule: while the list is empty this pins that it
    // was emptied on purpose rather than left empty by accident, and it is the line a
    // reviewer reads when a state is added that does say the failure - the member
    // belongs in the list, and this case is where that shows up.
    expect(MONEY_STATES_THAT_SAY_THE_FAILURE).toEqual([]);
  });
});
