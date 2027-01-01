// The switch that decides whether a seller can ask for their money.
//
// It is one read, asked by the seller's wallet payload, the admin console's withdrawals payload and
// the request route's refusal, and it is configuration rather than a constant - so its mapping is the
// thing to pin: which spellings open it, which close it, and what an operator's typo does.
//
// The line the mapping draws is the argument. NOBODY DECIDING IS NOT A DECISION TO CLOSE: unset and
// empty are open, because Zeyad decided on 31 December to open withdrawals and the default is that
// decision. SOMEBODY DECIDING SOMETHING UNREADABLE IS: a value that is set and cannot be read as an
// opening closes the door, because the reason to touch this variable in a hurry is nearly always to
// close, and a wrong closed withholds money and is fixed by editing one value, while a wrong open pays
// out and a log line does not bring it back. The two cases below are separate for that reason.
import { withdrawalsOpen } from "@packages/utils/withdrawals-switch";
import { withdrawalAvailabilityRefusal, WITHDRAWALS_CLOSED_REASON } from "@packages/utils/seller-payout-destinations";

const withVariable = <T,>(value: string | undefined, run: () => T): T => {
  const before = process.env.WITHDRAWALS_OPEN;
  if (value === undefined) delete process.env.WITHDRAWALS_OPEN;
  else process.env.WITHDRAWALS_OPEN = value;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.WITHDRAWALS_OPEN;
    else process.env.WITHDRAWALS_OPEN = before;
  }
};

// A fresh module per case: the warning fires once per process, and a case that inherited another
// case's call would pass on a warning it never earned.
const fresh = () => {
  let mod: any;
  jest.isolateModules(() => {
    mod = require("@packages/utils/withdrawals-switch");
  });
  return mod.withdrawalsOpen as (raw?: string) => boolean;
};

describe("the withdrawals switch", () => {
  it("is open when nothing sets it, because nobody deciding is not a decision to close", () => {
    // The deployed default: a deployment that says nothing about the switch has not asked for it to
    // be shut, and the decision of 31 December is what stands. No warning either - there is nothing
    // to warn about.
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const open = fresh();
      expect(open(undefined)).toBe(true);
      expect(open("")).toBe(true);
      expect(open("   ")).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("opens for every spelling of true, and logs nothing about any of them", () => {
    // The warning is the only control on a misread, so it must not cry wolf on a deployment that
    // configured this exactly as the module documents: before the OPEN set existed, `true`, `1`, `on`
    // and `yes` fell through to the unrecognised branch and logged "not a value this switch
    // recognises" on the first wallet read.
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const open = fresh();
      for (const value of ["true", "TRUE", "1", "on", "yes", " on "]) {
        expect(open(value)).toBe(true);
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("closes for the four spellings it names, and nothing else", () => {
    for (const value of ["false", "FALSE", "0", "off", "no", " false "]) {
      expect(withdrawalsOpen(value)).toBe(false);
    }
  });

  it("closes on a value it cannot read, and says so once, in a sentence that matches what it did", () => {
    // A value somebody set is somebody trying to decide, and the reason to touch this variable in a
    // hurry is nearly always to close - so a value this switch cannot read as an opening closes it.
    // Wrong-closed withholds money, is visible on the screen and is fixed by editing one value;
    // wrong-open pays out and a log line does not bring it back. The warning is once per process, not
    // once per wallet read, and its sentence has to agree with the branch: a warning saying "so
    // withdrawals are open" while the door shuts is false at the exact moment it is printed.
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const open = fresh();
      expect(open("fales")).toBe(false);
      expect(open("nope")).toBe(false);
      expect(open("closed")).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      const sentence = String(warn.mock.calls[0][0]);
      expect(sentence).toContain('WITHDRAWALS_OPEN="fales"');
      expect(sentence).toContain("withdrawals are closed");
      expect(sentence).toContain("true, 1, on or yes");
    } finally {
      warn.mockRestore();
    }
  });

  it("is the read the refusal helper asks, so the screen and the endpoint cannot disagree", () => {
    // The wiring, not the mapping: `withdrawalAvailabilityRefusal`'s default argument is this
    // function, which is how the request route reaches the same value the wallet payload carries.
    expect(withVariable(undefined, () => withdrawalAvailabilityRefusal())).toBeNull();
    expect(withVariable("false", () => withdrawalAvailabilityRefusal())).toBe(WITHDRAWALS_CLOSED_REASON);
  });
});
