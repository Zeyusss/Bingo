/**
 * Where a seller can be paid, and how much of their balance they can ask for, without a
 * database.
 *
 * The rail sends money to an issuer plus that issuer's identifiers, and it refuses a
 * payout for reasons a screen should have caught first: a wallet number of the wrong
 * length, a bank payout with no bank code, an amount under the channel's minimum, a
 * recipient who has already taken their daily or monthly cap. Each of those is a case
 * here, because the seller reads the answer before the money is asked for rather than
 * after the rail refuses it.
 */
import { DESTINATION_TYPES } from "../../packages/utils/seller-payout-destinations";
import {
  BANK_ISSUERS,
  COUNTED_TOWARD_CAPS,
  MINIMUM_MINOR_BY_ISSUER,
  PAYOUT_ISSUERS,
  SETTLEMENT_NOT_SCHEDULED,
  SETTLEMENT_WINDOW_BY_TYPE,
  SETTLEMENT_WINDOW_REASON_BY_TYPE,
  WALLET_CAP_MINOR,
  WALLET_ISSUERS,
  isBankIssuer,
  isPayoutIssuer,
  isWalletIssuer,
  settlementChoicesFor,
  settlementForIssuer,
  settlementWindowForType,
  withdrawalAmountRefusal,
} from "../../packages/utils/seller-withdrawal";

describe("the seven issuers", () => {
  it("are the rail's own names, split into wallets and banks", () => {
    expect([...PAYOUT_ISSUERS]).toEqual([
      "vodafone",
      "etisalat",
      "orange",
      "bank_wallet",
      "bank_card",
      "instant_bank",
      "post",
    ]);
    expect([...WALLET_ISSUERS]).toEqual(["vodafone", "etisalat", "orange", "bank_wallet"]);
    expect([...BANK_ISSUERS]).toEqual(["bank_card", "instant_bank"]);
    expect(isWalletIssuer("bank_wallet")).toBe(true);
    expect(isWalletIssuer("bank_card")).toBe(false);
    expect(isBankIssuer("instant_bank")).toBe(true);
    expect(isPayoutIssuer("instapay")).toBe(false);
  });
});

describe("each channel promises its own speed", () => {
  it("says a wallet is final on the spot and a card takes working days", () => {
    expect(settlementForIssuer("vodafone").kind).toBe("instant");
    expect(settlementForIssuer("bank_wallet").kind).toBe("instant");
    expect(settlementForIssuer("bank_card")).toEqual({
      kind: "working_days",
      days: 3,
      label: "Arrives within 3 working days",
    });
    expect(settlementForIssuer("instant_bank").kind).toBe("hours");
  });

  it("gives Egypt Post its 2:00 PM cut-off instead of flattening it to a day count", () => {
    // A cut-off is not a duration: before 2:00 PM it is the next business day, after it the
    // channel takes two. Promising "next business day" to an afternoon request would be a
    // speed the rail does not keep.
    expect(settlementForIssuer("post")).toEqual({
      kind: "cutoff",
      cutoffHour: 14,
      label: "Submitted before 2:00 PM: next business day. After 2:00 PM: within 2 business days.",
    });
    expect(settlementForIssuer("post").days).toBeUndefined();
  });
});

describe("the channel's own minimums", () => {
  it("are 1 EGP on wallets, 5 on a card payout or a Post payout, and 112 on instant bank", () => {
    expect(MINIMUM_MINOR_BY_ISSUER.vodafone).toBe(100);
    expect(MINIMUM_MINOR_BY_ISSUER.bank_wallet).toBe(100);
    expect(MINIMUM_MINOR_BY_ISSUER.bank_card).toBe(500);
    expect(MINIMUM_MINOR_BY_ISSUER.post).toBe(500);
    expect(MINIMUM_MINOR_BY_ISSUER.instant_bank).toBe(11200);
    // Every issuer has a figure, so no channel falls through a missing minimum.
    for (const issuer of PAYOUT_ISSUERS) expect(MINIMUM_MINOR_BY_ISSUER[issuer]).toBeGreaterThan(0);
  });

  it("refuse an amount below them, with the figure in the message", () => {
    expect(
      withdrawalAmountRefusal({ issuer: "instant_bank", amountMinor: 11199 }),
    ).toBe("The smallest payout on this channel is 112.00 EGP.");
    expect(withdrawalAmountRefusal({ issuer: "instant_bank", amountMinor: 11200 })).toBeNull();
    expect(withdrawalAmountRefusal({ issuer: "bank_card", amountMinor: 499 })).toBe(
      "The smallest payout on this channel is 5.00 EGP.",
    );
    expect(withdrawalAmountRefusal({ issuer: "bank_card", amountMinor: 500 })).toBeNull();
    expect(withdrawalAmountRefusal({ issuer: "orange", amountMinor: 99 })).toBe(
      "The smallest payout on this channel is 1.00 EGP.",
    );
    expect(withdrawalAmountRefusal({ issuer: "post", amountMinor: 499 })).toBe(
      "The smallest payout on this channel is 5.00 EGP.",
    );
  });
});

describe("the wallet caps, which are per recipient and not per shop", () => {
  it("caps one payout at 60,000 EGP", () => {
    expect(WALLET_CAP_MINOR.perTransaction).toBe(6_000_000);
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 6_000_001 })).toBe(
      "A wallet payout is capped at 60,000.00 EGP.",
    );
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 6_000_000 })).toBeNull();
  });

  it("counts what the recipient has already taken today", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "etisalat",
        amountMinor: 100,
        sentTodayMinor: 5_999_950,
      }),
    ).toBe(
      "This wallet has 59,999.50 EGP committed today and can take 0.50 EGP more before the daily cap of 60,000.00 EGP.",
    );
    // Exactly at the cap is allowed; one piastre more is not. 100 is the channel's own
    // 1 EGP minimum, so this is a payout the rail would otherwise accept.
    expect(
      withdrawalAmountRefusal({ issuer: "etisalat", amountMinor: 100, sentTodayMinor: 5_999_900 }),
    ).toBeNull();
  });

  it("counts the month as well, at 200,000 EGP", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "bank_wallet",
        amountMinor: 200,
        sentThisMonthMinor: 19_999_900,
      }),
    ).toBe(
      "This wallet has 199,999.00 EGP committed this month and can take 1.00 EGP more before the monthly cap of 200,000.00 EGP.",
    );
  });

  it("does not apply a wallet cap to a bank payout", () => {
    expect(
      withdrawalAmountRefusal({
        issuer: "bank_card",
        amountMinor: 20_000_000,
        sentTodayMinor: 20_000_000,
        sentThisMonthMinor: 80_000_000,
      }),
    ).toBeNull();
  });

  it("refuses a zero or negative amount before any channel rule", () => {
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: 0 })).toBe(
      "Enter an amount greater than zero.",
    );
    expect(withdrawalAmountRefusal({ issuer: "vodafone", amountMinor: -500 })).toBe(
      "Enter an amount greater than zero.",
    );
  });

  it("counts a pending request toward the caps, because the rail will send it", () => {
    // Only approved rows were counted, so three pending 60,000 requests to one wallet all
    // passed this check and the rail refused the second at send time. A declined or
    // cancelled row stops counting by its own status, so the headroom comes back.
    expect([...COUNTED_TOWARD_CAPS]).toEqual(["pending", "approved"]);
  });
});

describe("what an approval may promise", () => {
  it("offers a channel's own window where one is published, and nothing else where none is", () => {
    // The table in both directions: every entry with a window offers the unscheduled answer
    // and that window's own label, and every null entry offers the unscheduled answer alone.
    let withWindow = 0;
    let withoutWindow = 0;
    for (const [type, window] of Object.entries(SETTLEMENT_WINDOW_BY_TYPE)) {
      const choices = settlementChoicesFor(type);
      if (window) {
        withWindow += 1;
        expect({ type, choices }).toEqual({ type, choices: [SETTLEMENT_NOT_SCHEDULED, window.label] });
      } else {
        withoutWindow += 1;
        expect({ type, choices }).toEqual({ type, choices: [SETTLEMENT_NOT_SCHEDULED] });
      }
    }
    // Counted, so a table that quietly lost its windows cannot pass by looping over fewer. The
    // seven Paymob channels plus the five rails whose windows row 1212 publishes; the three that
    // publish none are the manual transfer, the retired Stripe destination, and Western Union,
    // whose cash-pickup arm the cited page times in minutes while the sending leg for our
    // corridors is not published at all.
    expect(withWindow).toBe(PAYOUT_ISSUERS.length + 5);
    expect(withoutWindow).toBe(3);
  });

  it("follows the window table, not the payout-issuer list", () => {
    // The defect this row closes: the list was decided by isPayoutIssuer, so a global rail
    // with a published window could still only be recorded as unscheduled, and a Paymob
    // channel whose window had been withdrawn would still have offered one. Both directions
    // are asserted here, on a table that differs from the real one in exactly those two keys.
    expect(isPayoutIssuer("wise")).toBe(false);
    const table = {
      ...SETTLEMENT_WINDOW_BY_TYPE,
      wise: { kind: "hours" as const, label: "Arrives within a few hours" },
      post: null,
    };
    expect(settlementChoicesFor("wise", table)).toEqual([
      SETTLEMENT_NOT_SCHEDULED,
      "Arrives within a few hours",
    ]);
    expect(settlementChoicesFor("post", table)).toEqual([SETTLEMENT_NOT_SCHEDULED]);
    // The real table is untouched by that, which is what makes the two lines above about the
    // table rather than about the type: post still publishes its window here.
    expect(settlementChoicesFor("post")).toHaveLength(2);
  });

  it("answers nothing for a type the table does not know, rather than guessing a window", () => {
    expect(settlementWindowForType("instapay")).toBeNull();
    expect(settlementChoicesFor("instapay")).toEqual([SETTLEMENT_NOT_SCHEDULED]);
    expect(settlementChoicesFor(null)).toEqual([SETTLEMENT_NOT_SCHEDULED]);
    expect(settlementChoicesFor(undefined)).toEqual([SETTLEMENT_NOT_SCHEDULED]);
    // Whitespace is trimmed before the lookup, and a type with no window still answers none.
    expect(settlementWindowForType("  manual_bank_transfer  ")).toBeNull();
  });
});

describe("the settlement window table follows the destination type table", () => {
  // Row 1206. The choices an approval offers are read from SETTLEMENT_WINDOW_BY_TYPE, which
  // is keyed by destination type rather than by the payout-issuer list, so a global rail that
  // goes live offers its own window instead of only "not scheduled yet". That only holds while
  // every destination type has an entry: a type added to the marketplace and missed here would
  // fall through to the unscheduled answer silently, and the admin could not record what is
  // true. The type annotation makes a missing entry a compile error; these cases make the same
  // fact visible in the suite and catch a key that names nothing.
  it("carries an entry for every destination type, including the ones with no window", () => {
    for (const type of DESTINATION_TYPES) {
      expect(Object.prototype.hasOwnProperty.call(SETTLEMENT_WINDOW_BY_TYPE, type)).toBe(true);
    }
  });

  it("carries no entry for a type the marketplace does not know", () => {
    const known = new Set<string>(DESTINATION_TYPES as readonly string[]);
    for (const key of Object.keys(SETTLEMENT_WINDOW_BY_TYPE)) {
      expect(known.has(key)).toBe(true);
    }
  });

  it("offers the unscheduled answer alone on every type that publishes no window", () => {
    // The three that publish none, each with a stated reason rather than an empty cell: a person
    // moves a manual transfer, the Stripe destination is retired from the offer (row 1212), and
    // Western Union pays out at an agent counter whose sending leg the cited page does not time.
    for (const type of ["manual_bank_transfer", "stripe_connect", "western_union"] as const) {
      expect(SETTLEMENT_WINDOW_BY_TYPE[type]).toBeNull();
      expect(settlementChoicesFor(type)).toEqual([SETTLEMENT_NOT_SCHEDULED]);
      expect(SETTLEMENT_WINDOW_REASON_BY_TYPE[type]).toEqual(expect.any(String));
    }
    // And the rails that publish one are exactly the seven Paymob channels plus five named rails.
    const publishers = DESTINATION_TYPES.filter((type) => SETTLEMENT_WINDOW_BY_TYPE[type] !== null);
    expect(publishers).toHaveLength(PAYOUT_ISSUERS.length + 5);
  });

  it("offers the channel's own window where the destination publishes one", () => {
    for (const issuer of PAYOUT_ISSUERS) {
      const window = SETTLEMENT_WINDOW_BY_TYPE[issuer];
      expect(window).not.toBeNull();
      expect(settlementChoicesFor(issuer)).toEqual([SETTLEMENT_NOT_SCHEDULED, window!.label]);
    }
  });
});
