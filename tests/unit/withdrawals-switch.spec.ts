// The switch that decides whether a seller can ask for their money.
//
// It is one read, asked by the seller's wallet payload, the admin console's queue and the request
// route's refusal, and it is a setting on the admin dashboard rather than a constant or an
// environment variable - so its mapping is the thing to pin: which stored values open it, which
// close it, and what a value nobody meant does.
//
// The line the mapping draws is the argument. NOBODY DECIDING IS NOT A DECISION TO CLOSE, and it is
// not a decision to open either: an unset row is `never-set`, closed, and the admin screen says
// nobody has opened withdrawals yet rather than telling an operator somebody closed them.
// SOMEBODY STORING SOMETHING UNREADABLE IS A DECISION THIS PLATFORM CANNOT READ: the string "true"
// where a boolean belongs, a 1, an object - it closes the door and names itself, because a wrong
// closed withholds money and is fixed by setting it again, while a wrong open pays out and a log
// line does not bring it back.
import {
  withdrawalsOpenFrom,
  withdrawalsSwitchStateOf,
} from "@packages/utils/withdrawals-switch";
import {
  withdrawalAvailabilityRefusal,
  WITHDRAWALS_CLOSED_REASON,
} from "@packages/utils/seller-payout-destinations";

describe("the withdrawals switch", () => {
  it("is open only for a stored true", () => {
    expect(withdrawalsOpenFrom(true)).toBe(true);
    expect(withdrawalsSwitchStateOf(true)).toBe("open");
  });

  it("is closed, and says an admin closed it, for a stored false", () => {
    expect(withdrawalsOpenFrom(false)).toBe(false);
    expect(withdrawalsSwitchStateOf(false)).toBe("closed");
  });

  it("is closed and says nobody has set it when the row is absent", () => {
    // A fresh database, and a deployment that has never flipped the switch: closed, because the door
    // that lets money leave a seller's balance is not the one to inherit open - and `never-set` is
    // its own state so the screen can offer the decision instead of reporting one.
    for (const stored of [undefined, null]) {
      expect(withdrawalsOpenFrom(stored)).toBe(false);
      expect(withdrawalsSwitchStateOf(stored)).toBe("never-set");
    }
  });

  it("closes on every value it cannot read, and calls it unreadable rather than unset", () => {
    // The spellings the environment variable used to accept are the reason this list exists: every
    // one of them is a string, and a string in a boolean column is a hand edit or a bad writer, not
    // a decision. None of them opens the door, and none of them is reported as "nobody has set it".
    for (const stored of ["true", "false", "1", "0", "yes", "on", "", 1, 0, {}, [], NaN]) {
      expect(withdrawalsOpenFrom(stored)).toBe(false);
      expect(withdrawalsSwitchStateOf(stored)).toBe("unreadable");
    }
  });

  it("is the read the refusal helper asks, and the helper takes the answer rather than finding one", () => {
    // The wiring, not the mapping: the request route reads the setting once and hands the answer to
    // the decision, so the refusal cannot be made on a value nobody read. Called with nothing at all
    // - a caller that read nothing - the door is closed, the same direction an unreadable row fails.
    expect(withdrawalAvailabilityRefusal(true)).toBeNull();
    expect(withdrawalAvailabilityRefusal(false)).toBe(WITHDRAWALS_CLOSED_REASON);
    expect(withdrawalAvailabilityRefusal(undefined as any)).toBe(WITHDRAWALS_CLOSED_REASON);
  });
});
