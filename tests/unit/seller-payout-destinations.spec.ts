/**
 * Every rail a seller might want, which of them this platform can actually pay, and the
 * three rules that keep a destination from being swapped under a payout: the cooling
 * period, the freeze while a withdrawal is open, and the re-authentication requirement.
 *
 * The capability is on the TYPE, not the row, and it resolves from configuration: that is
 * the part worth pinning, because PayPal and Wise stop being payable when the sending
 * entity moves, and the model must not need a code change for that.
 */
import {
  DESTINATION_AUDIT_ACTIONS,
  DESTINATION_CURRENCIES,
  WITHDRAWALS_CLOSED_REASON,
  currencyRefusal,
  withdrawalAvailabilityRefusal,
  DESTINATION_COOLING_MINUTES,
  DESTINATION_TYPES,
  REAUTH_WINDOW_MINUTES,
  WISE_API_FUNDING_COUNTRIES,
  automaticPayoutRefusal,
  coolingOpensIn,
  coolingOpensLabel,
  coolingRefusal,
  coolingSentence,
  destinationAuditEntry,
  canonicalIdentifierOf,
  destinationCapability,
  destinationCapabilities,
  destinationEditRefusal,
  destinationRefusal,
  isDestinationType,
  maskIdentifier,
  maskStoredIdentifier,
  payoutCapabilityRefusal,
  payoutRailConfig,
  reauthRefusal,
  settlementForDestination,
} from "../../packages/utils/seller-payout-destinations";
import {
  SETTLEMENT_WINDOW_BY_TYPE,
  SETTLEMENT_WINDOW_REASON_BY_TYPE,
  SETTLEMENT_WINDOW_SOURCE_BY_TYPE,
  settlementWindowForType,
} from "../../packages/utils/seller-withdrawal";
import { RETIRED_DESTINATION_SENTENCE, isRetiredDestination } from "../../packages/utils/seller-payout-retired";

const today = payoutRailConfig({
  PAYOUT_LIVE_TYPES: "vodafone,etisalat,orange,bank_wallet,bank_card,instant_bank,post,manual_bank_transfer",
  PAYOUT_SENDER_COUNTRY: "EG",
});

const wallet = {
  type: "vodafone",
  holderName: "Zeyad Mohamed",
  label: "My Vodafone",
  identifier: "01012345678",
};

const bank = {
  type: "bank_card",
  holderName: "Zeyad Mohamed",
  label: "CIB",
  identifier: "EG380019000500000000263180002",
  bankCode: "0019",
  bankTransactionType: "NEXT_DAY",
};

const post = {
  type: "post",
  holderName: "Zeyad Mohamed",
  label: "Post office",
  identifier: "29810011234567",
};

const paypal = {
  type: "paypal",
  holderName: "Zeyad Mohamed",
  label: "PayPal",
  identifier: "seller@example.test",
};

const payoneer = {
  type: "payoneer",
  holderName: "Zeyad Mohamed",
  label: "Payoneer",
  identifier: "seller@example.test",
};

const wise = {
  type: "wise",
  holderName: "Zeyad Mohamed",
  label: "Wise",
  identifier: "seller@example.test",
};

const stripe = {
  type: "stripe_connect",
  holderName: "Zeyad Mohamed",
  label: "Stripe",
  identifier: "acct_1QabCDefGhIjKlMn",
};

const westernUnion = {
  type: "western_union",
  holderName: "Zeyad Mohamed",
  label: "WU",
  identifier: "+201068914750",
};

const swift = {
  type: "swift_wire",
  holderName: "Zeyad Mohamed",
  label: "HSBC London",
  identifier: "GB33BUKB20201555555555",
  bankCode: "BUKBGB22",
};

const manual = {
  type: "manual_bank_transfer",
  holderName: "Zeyad Mohamed",
  label: "Hand transfer",
  identifier: "0012345678901234",
};

describe("the destination types", () => {
  it("cover the seven Paymob rails, the global ones, cash and agent, swift, and manual", () => {
    expect([...DESTINATION_TYPES]).toEqual([
      "vodafone",
      "etisalat",
      "orange",
      "bank_wallet",
      "bank_card",
      "instant_bank",
      "post",
      "paypal",
      "payoneer",
      "wise",
      "stripe_connect",
      "western_union",
      "moneygram",
      "swift_wire",
      "manual_bank_transfer",
    ]);
    expect(isDestinationType("moneygram")).toBe(true);
    expect(isDestinationType("instapay")).toBe(false);
  });

  it("are live today only for the seven Paymob rails and a manual transfer", () => {
    const live = destinationCapabilities(today)
      .filter((entry) => entry.state === "live")
      .map((entry) => entry.type);
    expect(live).toEqual([
      "vodafone",
      "etisalat",
      "orange",
      "bank_wallet",
      "bank_card",
      "instant_bank",
      "post",
      "manual_bank_transfer",
    ]);
  });

  it("say which account each unlive rail is missing, not that it is impossible", () => {
    // stripe_connect is not in this list: it is retired, not waiting for an account, and the
    // case below is where its own sentence is pinned.
    for (const type of ["paypal", "payoneer", "wise", "western_union", "moneygram", "swift_wire"] as const) {
      const found = destinationCapability(type, today);
      expect({ type, state: found?.state }).toEqual({ type, state: "needs_account" });
      expect(found?.payable).toBe(false);
      expect(found?.reason).toMatch(/^We do not have /);
    }
    // PayPal's reason is the real one: payouts cannot be sent from Egypt at all.
    expect(destinationCapability("paypal", today)?.reason).toMatch(/Egypt is not one of them/);
    expect(payoutCapabilityRefusal("paypal", today)).toBe(
      destinationCapability("paypal", today)?.reason,
    );
    expect(payoutCapabilityRefusal("vodafone", today)).toBeNull();
    expect(payoutCapabilityRefusal("instapay", today)).toBe("Choose where the money should go.");
  });

  it("flip from configuration rather than from code, so the sending entity decides", () => {
    const afterEntity = payoutRailConfig({
      PAYOUT_LIVE_TYPES: "vodafone,etisalat,orange,bank_wallet,bank_card,instant_bank,post,manual_bank_transfer,paypal",
      PAYOUT_SENDER_COUNTRY: "AE",
    });
    expect(destinationCapability("paypal", afterEntity)).toMatchObject({
      state: "live",
      payable: true,
      reason: null,
    });
    // Everything not configured stays as it was.
    expect(destinationCapability("wise", afterEntity)?.state).toBe("needs_account");
    // With no configuration at all the default is what is true today.
    expect(payoutRailConfig({}).senderCountry).toBeNull();
    expect(payoutRailConfig({}).liveTypes).toContain("manual_bank_transfer");
    expect(payoutRailConfig({}).liveTypes).not.toContain("paypal");
  });
});

describe("whether a payout can leave unattended", () => {
  it("is a separate question from being payable", () => {
    // Live and automatic through Paymob.
    expect(automaticPayoutRefusal("vodafone", today)).toBeNull();
    // Live and never automatic: a person sends it.
    expect(automaticPayoutRefusal("manual_bank_transfer", today)).toMatch(/never unattended/);
    // Not live, and not settled either.
    expect(automaticPayoutRefusal("western_union", today)).toMatch(/not settled/);
    expect(automaticPayoutRefusal("instapay", today)).toBe("Choose where the money should go.");
  });

  it("turns on where the sending entity is registered for Wise, and only there", () => {
    expect([...WISE_API_FUNDING_COUNTRIES]).toEqual(["US", "CA", "AU", "NZ", "SG", "MY"]);
    const fromEgypt = automaticPayoutRefusal("wise", today);
    expect(fromEgypt).toMatch(/funded by hand in the Wise dashboard/);
    // The six that can fund through the API, and one that cannot.
    for (const country of WISE_API_FUNDING_COUNTRIES) {
      expect(
        automaticPayoutRefusal("wise", payoutRailConfig({ PAYOUT_SENDER_COUNTRY: country })),
      ).toBeNull();
    }
    expect(
      automaticPayoutRefusal("wise", payoutRailConfig({ PAYOUT_SENDER_COUNTRY: "EG" })),
    ).toBe(fromEgypt);
    // A deployment that has not said where its entity is gets the refusal, not the benefit
    // of the doubt.
    expect(automaticPayoutRefusal("wise", payoutRailConfig({}))).toBe(fromEgypt);
  });

  it("does not let a live conditional rail slip through", () => {
    const wiseLiveInEgypt = payoutRailConfig({
      PAYOUT_LIVE_TYPES: "wise",
      PAYOUT_SENDER_COUNTRY: "EG",
    });
    expect(destinationCapability("wise", wiseLiveInEgypt)?.payable).toBe(true);
    expect(automaticPayoutRefusal("wise", wiseLiveInEgypt)).toMatch(/cannot be unattended/);
  });
});

// The seven Paymob channels: their windows come from settlementForIssuer and are sourced on that
// table, so they have no entry in SETTLEMENT_WINDOW_SOURCE_BY_TYPE.
const PAYMOB_WINDOW_TYPES: readonly string[] = [
  "vodafone",
  "etisalat",
  "orange",
  "bank_wallet",
  "bank_card",
  "instant_bank",
  "post",
];

describe("the settlement promise", () => {
  it("comes from the Paymob channel table for the seven, unchanged", () => {
    expect(settlementForDestination("vodafone")).toEqual({
      known: true,
      promise: { kind: "instant", label: "Arrives immediately" },
    });
    expect(settlementForDestination("post")).toEqual({
      known: true,
      promise: {
        kind: "cutoff",
        cutoffHour: 14,
        label: "Submitted before 2:00 PM: next business day. After 2:00 PM: within 2 business days.",
      },
    });
    expect(settlementForDestination("bank_card")).toMatchObject({ known: true, promise: { days: 3 } });
  });

  it("is not invented for a rail that publishes none, and says why it publishes none", () => {
    // The two that publish no window, each with a stated reason rather than an empty cell: a
    // manual transfer because a person moves it, and the retired rail because it is not offered.
    for (const type of ["manual_bank_transfer", "stripe_connect", "western_union"] as const) {
      // The stated reason is the sentence, not a comment beside it: the answer has to come from
      // SETTLEMENT_WINDOW_REASON_BY_TYPE, or the table is dead code claiming an effect.
      expect({ type, settlement: settlementForDestination(type) }).toEqual({
        type,
        settlement: { known: false, label: SETTLEMENT_WINDOW_REASON_BY_TYPE[type] },
      });
      expect(SETTLEMENT_WINDOW_REASON_BY_TYPE[type]).toBeTruthy();
      expect(SETTLEMENT_WINDOW_SOURCE_BY_TYPE[type]).toBeUndefined();
    }
    expect(settlementForDestination("instapay")).toBeNull();
    // The state is what the create route refuses on, and "needs_account" walked straight
    // through it: a request could still be given a retired destination with isDefault set while
    // the offer list had already stopped showing it. This is the assertion the probe would have
    // caught.
    expect(destinationCapability("stripe_connect")?.state).toBe("unsupported");
    expect(destinationCapability("stripe_connect")?.payable).toBe(false);
    expect(destinationCapability("manual_bank_transfer")?.state).not.toBe("unsupported");
  });

  it("has an entry for every destination type, so a type cannot exist on one side only", () => {
    // The window table is the source of truth for what a channel publishes and
    // DESTINATION_TYPES is the source of truth for which types exist. A type added to one and
    // not the other used to fall back silently; this fails instead. Null is an answer, "no
    // window published", and absence is not.
    expect(Object.keys(SETTLEMENT_WINDOW_BY_TYPE).sort()).toEqual([...DESTINATION_TYPES].sort());
    // Which types publish a window, pinned. Adding one for a global rail changes what a seller
    // is promised, so it is a decision that edits this list rather than a quiet table entry.
    expect(DESTINATION_TYPES.filter((type) => settlementWindowForType(type) !== null)).toEqual([
      "vodafone",
      "etisalat",
      "orange",
      "bank_wallet",
      "bank_card",
      "instant_bank",
      "post",
      "paypal",
      "payoneer",
      "wise",
      "moneygram",
      "swift_wire",
    ]);
    // The reason map covers the same types the window table does, so a type cannot exist on one
    // side only; and every window has a source beside it.
    expect(Object.keys(SETTLEMENT_WINDOW_REASON_BY_TYPE).sort()).toEqual([...DESTINATION_TYPES].sort());
    for (const type of DESTINATION_TYPES) {
      if (settlementWindowForType(type) === null) {
        expect({ type, reason: SETTLEMENT_WINDOW_REASON_BY_TYPE[type] }).toEqual({
          type,
          reason: expect.any(String),
        });
      } else if (!PAYMOB_WINDOW_TYPES.includes(type)) {
        // Every window this row added carries its source beside the value. The seven Paymob
        // channels are the exception on purpose: their windows come from settlementForIssuer, and
        // their sources are documented on that table rather than repeated here.
        expect({ type, source: SETTLEMENT_WINDOW_SOURCE_BY_TYPE[type] }).toEqual({
          type,
          source: expect.any(String),
        });
      }
    }
  });

  it("reads the window table for the destination answer too, so the two cannot disagree", () => {
    // A table where the two sets differ: a non-Paymob rail that publishes a window, and a
    // Paymob channel that publishes none. Both answers have to follow the table, which is what
    // makes this about the source of truth rather than about today's coincidence that the
    // window set and the issuer set are the same seven.
    const table = {
      ...SETTLEMENT_WINDOW_BY_TYPE,
      wise: { kind: "hours" as const, label: "Arrives within a few hours" },
      vodafone: null,
    };
    expect(settlementForDestination("wise", table)).toMatchObject({
      known: true,
      promise: { label: "Arrives within a few hours" },
    });
    expect(settlementForDestination("vodafone", table)).toMatchObject({ known: false });
    // The real table still answers the seven, so the lines above are about the table.
    expect(settlementForDestination("vodafone")).toMatchObject({ known: true });
    // The reachability half of the row: a rail can be live and still publish no window. The
    // manual transfer is live today and publishes none, so it reaches the approval list as the
    // unscheduled answer alone.
    expect(destinationCapability("manual_bank_transfer", today)?.payable).toBe(true);
    expect(settlementForDestination("manual_bank_transfer")).toMatchObject({ known: false });
  });

  it("says why a rail publishes no window, and says a different thing for each situation", () => {
    // The reviewer's defect: the unscheduled answer said "we do not have an account to send this
    // payout from", which is false on a rail that is live. The first fix gave every null in the
    // table one sentence, and that sentence was a settings gap - so a seller on a retired
    // destination was told a time was not agreed yet instead of being told to choose another
    // destination. SETTLEMENT_WINDOW_REASON_BY_TYPE is where the three situations are told
    // apart, and this case is what makes the answer come from it.
    expect(destinationCapability("manual_bank_transfer", today)?.payable).toBe(true);
    const live = settlementForDestination("manual_bank_transfer");
    expect(live?.known).toBe(false);
    const handLabel = (live as { label: string }).label;
    expect(handLabel).toBe(
      "A person sends this transfer by hand and records the reference, so no window is promised for it.",
    );
    // The claim that was untrue: an account we do not have.
    expect(handLabel).not.toMatch(/account/i);
    // The other rail that publishes none is not a settings gap either, and it must not read like
    // the hand transfer: it is retired, so its sentence has to send the seller somewhere else.
    const retired = settlementForDestination("stripe_connect") as { known: false; label: string };
    expect(retired.known).toBe(false);
    expect(retired.label).toBe(RETIRED_DESTINATION_SENTENCE);
    expect(retired.label).not.toBe(handLabel);
    expect(retired.label).toMatch(/choose another destination/i);
    // And the half a seller with money on it needs: a person has to move the balance, because a
    // withdrawal attempt on a retired destination is refused. "Choose another destination" alone
    // reads as if the money is gone.
    expect(retired.label).toMatch(/balance/i);
    expect(retired.label).toMatch(/a person has to move that money for you/i);
  });
});

describe("a destination has to be complete enough for its own rail", () => {
  it("accepts one of each shape", () => {
    for (const destination of [wallet, bank, post, paypal, payoneer, wise, stripe, westernUnion, swift, manual]) {
      expect({ type: destination.type, refusal: destinationRefusal(destination) }).toEqual({
        type: destination.type,
        refusal: null,
      });
    }
  });

  it("accepts a Payoneer payee id as well as an address", () => {
    expect(destinationRefusal({ ...payoneer, identifier: "12345678" })).toBeNull();
    expect(destinationRefusal({ ...payoneer, identifier: "1234" })).toMatch(/Payoneer account/);
  });

  it("refuses the wrong shape in the words the seller can act on", () => {
    expect(destinationRefusal({ ...wallet, identifier: "1012345678" })).toBe(
      "Enter the wallet number as 11 digits starting with 0.",
    );
    expect(destinationRefusal({ ...bank, identifier: "1234567890" })).toBe(
      "Enter the account number or IBAN: EG followed by 27 digits.",
    );
    expect(destinationRefusal({ ...bank, bankCode: "" })).toBe("Enter the bank code.");
    expect(destinationRefusal({ ...bank, bankTransactionType: "" })).toBe(
      "Choose the bank payout type.",
    );
    expect(destinationRefusal({ ...post, identifier: "2981001123456" })).toBe(
      "Enter the 14-digit national ID.",
    );
    expect(destinationRefusal({ ...paypal, identifier: "not an address" })).toBe(
      "Enter the PayPal email address or PayPal ID this account is paid to.",
    );
    expect(destinationRefusal({ ...wise, identifier: "seller" })).toBe(
      "Enter the email on the Wise account.",
    );
    expect(destinationRefusal({ ...stripe, identifier: "cus_1QabCDefGhIjKlMn" })).toBe(
      "Enter the Stripe account ID, which starts with acct_.",
    );
    expect(destinationRefusal({ ...westernUnion, identifier: "01068914750" })).toBe(
      "Enter the receiver's mobile number with its country code, like +201234567890.",
    );
    expect(destinationRefusal({ ...swift, bankCode: "BUKBGB" })).toBe(
      "Enter the bank's SWIFT or BIC code, which is 8 or 11 characters.",
    );
    expect(destinationRefusal({ ...swift, identifier: "GB33" })).toBe(
      "Enter the IBAN or the account number the transfer goes to.",
    );
    expect(destinationRefusal({ ...manual, identifier: "123" })).toBe(
      "Enter the account number the transfer should go to.",
    );
    expect(destinationRefusal({ ...wallet, holderName: "" })).toBe(
      "Enter the full name on the account.",
    );
    expect(destinationRefusal({ ...wallet, label: "" })).toBe(
      "Give this destination a name you will recognise.",
    );
  });

  it("lets a seller save a rail we cannot pay yet, and refuses one no one could use", () => {
    // Saving PayPal is allowed: the capability, not the form, is what stops a payout.
    expect(destinationRefusal(paypal)).toBeNull();
    // Saving nonsense is not.
    expect(destinationRefusal({ ...paypal, identifier: "" })).toMatch(/PayPal email address/);
  });
});

describe("what a read path may show", () => {
  it("shows the last four of a wallet or an IBAN, and nothing more", () => {
    expect(maskIdentifier("vodafone", "01012345678")).toBe("•••• 5678");
    expect(maskIdentifier("bank_card", "EG380019000500000000263180002")).toBe("•••• 0002");
    expect(maskIdentifier("paypal", "seller@example.test")).toBe("•••• test");
    expect(maskIdentifier("stripe_connect", "acct_1QabCDefGhIjKlMn")).toBe("•••• KlMn");
    expect(maskIdentifier("western_union", "+201068914750")).toBe("•••• 4750");
  });

  it("masks a national ID whole, because its last four are a date of birth", () => {
    expect(maskIdentifier("post", "29810011234567")).toBe("••••••••••••");
    expect(maskStoredIdentifier("post", "4567")).toBe("••••••••••••");
  });

  it("masks a stored row from its last four and never needs the value", () => {
    expect(maskStoredIdentifier("vodafone", "5678")).toBe("•••• 5678");
    expect(maskStoredIdentifier("vodafone", null)).toBe("••••");
    expect(maskIdentifier("vodafone", "")).toBe("");
  });
});

describe("the cooling period on a new or changed identifier", () => {
  const now = new Date("2026-12-08T10:00:00Z");

  it("lasts the setting's days and refuses a payout inside it, with the time it opens", () => {
    // Five days at the nominal 24-hour day. The real wait is calendar days in the marketplace zone
    // (destinationHoldEndsAt), so this figure is a label rather than the pricing - and it moves with
    // the unit, which is why it reads days here and not a day.
    expect(DESTINATION_COOLING_MINUTES).toBe(5 * 24 * 60);
    // The rule and nothing else: the hours are coolingOpensIn's to say, the instant is
    // coolingOpensLabel's, and the sentence that used to carry all three is where the card
    // ended up saying one fact three times with the first of them clipped by the select.
    expect(coolingRefusal({ payableAfter: new Date("2026-12-09T10:00:00Z"), now })).toBe(
      "This payout method cannot be paid out yet.",
    );
    expect(coolingRefusal({ payableAfter: new Date("2026-12-08T11:00:00Z"), now })).toBe(
      "This payout method cannot be paid out yet.",
    );
    // The short form the option carries, and the singular it needs when an hour is all that is left.
    expect(coolingOpensIn({ payableAfter: new Date("2026-12-09T10:00:00Z"), now })).toBe("24 hours");
    expect(coolingOpensIn({ payableAfter: new Date("2026-12-08T11:00:00Z"), now })).toBe("1 hour");
    expect(coolingOpensIn({ payableAfter: new Date("2026-12-08T09:59:00Z"), now })).toBeNull();
    expect(coolingOpensIn({ payableAfter: null, now })).toBeNull();
  });

  it("says the same true thing at both ends of the band the setting allows", () => {
    // The wait is a setting, banded one hour to thirty days. A sentence that named a day was false at
    // the short end - a destination added at 10:00 and opening at 11:00 can be paid the same day - and
    // understated the long end by a month. So the rule is a hold, and the instant it opens is the
    // sentence's own second half: true at one hour, true at seven hundred and twenty.
    const oneHour = coolingSentence({ payableAfter: new Date("2026-12-08T11:00:00Z"), now });
    expect(oneHour).toBe(
      "This payout method cannot be paid out yet. It opens on 8 December 2026 at 13:00.",
    );
    const thirtyDays = coolingSentence({ payableAfter: new Date("2027-01-07T10:00:00Z"), now });
    expect(thirtyDays).toBe(
      "This payout method cannot be paid out yet. It opens on 7 January 2027 at 12:00.",
    );
    // And neither of them claims a duration, which is the option's line to say.
    expect(oneHour).not.toContain("same day");
    expect(thirtyDays).not.toContain("24 hours");
  });

  it("refuses an unparseable payableAfter with a sentence instead of crashing on it", () => {
    // A hand-edited row or a bad migration leaves a date that does not parse. It is a real state,
    // and the only thing between it and a throw inside Intl.formatToParts is this sentence. Both
    // halves are pinned: the rule still refuses, and the label's own NaN check keeps the instant
    // out of the sentence rather than printing "Invalid Date" or throwing.
    expect(coolingRefusal({ payableAfter: "not-a-date", now })).toBe("This destination is still being set up.");
    expect(coolingSentence({ payableAfter: "not-a-date", now })).toBe("This destination is still being set up.");
    expect(coolingOpensLabel("not-a-date")).toBeNull();
    expect(coolingOpensIn({ payableAfter: "not-a-date", now })).toBeNull();
  });

  it("lets a payout through once the period has passed, and when there is none", () => {
    expect(coolingRefusal({ payableAfter: new Date("2026-12-08T09:59:00Z"), now })).toBeNull();
    expect(coolingRefusal({ payableAfter: null, now })).toBeNull();
    expect(coolingRefusal({ now })).toBeNull();
  });
});

describe("editing a destination", () => {
  it("is refused while a withdrawal is pending or approved, and the message names it", () => {
    expect(destinationEditRefusal({ openWithdrawals: [{ id: "wd_123", status: "pending" }] })).toBe(
      "One of your withdrawals from this destination has not finished. It cannot be changed until that withdrawal is finished - your requests are listed below, newest first.",
    );
    expect(
      destinationEditRefusal({
        openWithdrawals: [
          { id: "wd_123", status: "approved" },
          { id: "wd_124", status: "pending" },
        ],
      }),
    ).toBe(
      "One of your withdrawals from this destination has not finished, along with 1 more. It cannot be changed until that withdrawal is finished - your requests are listed below, newest first.",
    );
  });

  it("is allowed when every withdrawal on it is finished", () => {
    expect(
      destinationEditRefusal({
        openWithdrawals: [
          { id: "wd_1", status: "declined" },
          { id: "wd_2", status: "cancelled" },
        ],
      }),
    ).toBeNull();
    // Row 1133. The four finished states are named, so a state the table does not have
    // yet still freezes the destination: a "settling" is money committed, and the row it
    // is going to must not be swappable while it is.
    expect(destinationEditRefusal({ openWithdrawals: [{ id: "wd_9", status: "settling" }] })).toBe(
      'One of your withdrawals from this destination has not finished, in a state this screen cannot name. It cannot be changed until that withdrawal is finished - your requests are listed below, newest first.',
    );
    // Absent, not an empty pair of quotes: the row carries no state and the refusal says so,
    // because a frozen control with no reason is one the seller cannot act on.
    expect(destinationEditRefusal({ openWithdrawals: [{ id: "wd_10", status: "" }] })).toBe(
      'One of your withdrawals from this destination has not finished, in a state this screen cannot name. It cannot be changed until that withdrawal is finished - your requests are listed below, newest first.',
    );
    expect(destinationEditRefusal({ openWithdrawals: [{ id: "wd_9", status: "paid" }] })).toBeNull();
    expect(destinationEditRefusal({ openWithdrawals: [{ id: "wd_9", status: "failed" }] })).toBeNull();
    expect(destinationEditRefusal({ openWithdrawals: [] })).toBeNull();
    expect(destinationEditRefusal({})).toBeNull();
  });
});

describe("re-authentication before a destination changes", () => {
  const now = new Date("2026-12-08T10:00:00Z");
  const message = "Confirm your password before changing where your money is sent.";

  it("is required, and the window is fifteen minutes", () => {
    expect(REAUTH_WINDOW_MINUTES).toBe(15);
    expect(reauthRefusal({ now })).toBe(message);
    expect(reauthRefusal({ lastAuthAt: null, now })).toBe(message);
    // Inside the window it passes; exactly fifteen minutes still counts as recent, and
    // twenty is stale.
    expect(reauthRefusal({ lastAuthAt: new Date("2026-12-08T09:50:00Z"), now })).toBeNull();
    expect(reauthRefusal({ lastAuthAt: new Date("2026-12-08T09:45:00Z"), now })).toBeNull();
    expect(reauthRefusal({ lastAuthAt: new Date("2026-12-08T09:40:00Z"), now })).toBe(message);
    expect(reauthRefusal({ lastAuthAt: "2026-12-08T09:58:00Z", now })).toBeNull();
  });
});

describe("the audit trail", () => {
  it("records what changed by name, and the identifiers only masked", () => {
    expect([...DESTINATION_AUDIT_ACTIONS]).toEqual([
      "added",
      "edited",
      "archived",
      "reauth",
      "payout_refused",
      // The admin's account check: the row that says who asserted the name matches the
      // seller's identity documents, and when.
      "verified",
    ]);
    const entry = destinationAuditEntry({
      action: "edited",
      shopId: "shop_1",
      sellerId: "seller_1",
      actorId: "seller_1",
      actorRole: "seller",
      methodId: "pm_1",
      type: "vodafone",
      changedFields: ["identifier", "holderName"],
      beforeMasked: maskIdentifier("vodafone", "01012345678"),
      afterMasked: maskIdentifier("vodafone", "01099998888"),
      at: new Date("2026-12-08T10:00:00Z"),
    });
    expect(entry).toMatchObject({
      action: "edited",
      changedFields: ["holderName", "identifier"],
      beforeMasked: "•••• 5678",
      afterMasked: "•••• 8888",
      actorRole: "seller",
    });
    // Nothing in the row carries a plaintext identifier.
    expect(JSON.stringify(entry)).not.toContain("01012345678");
    expect(JSON.stringify(entry)).not.toContain("01099998888");
  });
});

describe("the currency a rail can pay", () => {
  it("is EGP for the seven Paymob channels and a hand transfer, and unsettled elsewhere", () => {
    for (const type of ["vodafone", "etisalat", "orange", "bank_wallet", "bank_card", "instant_bank", "post", "manual_bank_transfer"] as const) {
      expect(DESTINATION_CURRENCIES[type]).toEqual(["EGP"]);
    }
    for (const type of ["paypal", "payoneer", "wise", "stripe_connect", "western_union", "moneygram", "swift_wire"] as const) {
      expect(DESTINATION_CURRENCIES[type]).toBeNull();
    }
  });

  it("is refused rather than converted when the rail cannot pay it", () => {
    expect(currencyRefusal("vodafone", "EGP")).toBeNull();
    expect(currencyRefusal("vodafone", "egp")).toBeNull();
    expect(currencyRefusal("vodafone", "USD")).toBe(
      "Vodafone Cash is paid in EGP. A USD withdrawal cannot be sent to this destination.",
    );
    expect(currencyRefusal("paypal", "USD")).toBe(
      "We have not settled which currencies PayPal can pay, so a USD withdrawal cannot be checked against it.",
    );
    expect(currencyRefusal("vodafone", "pounds")).toBe(
      "Choose the currency the money should be sent in.",
    );
    expect(currencyRefusal("instapay", "EGP")).toBe("Choose where the money should go.");
  });
});

describe("whether withdrawals are open", () => {
  it("is one switch, and the reason the wallet gives is the same sentence", () => {
    // The switch is a setting now (withdrawals-switch.ts, read by `currentWithdrawalsOpen()`), and
    // this helper takes the answer rather than finding one: a caller that read nothing does not
    // compile, and one that passes nothing at all reads closed.
    expect(withdrawalAvailabilityRefusal(false)).toBe(WITHDRAWALS_CLOSED_REASON);
    expect(WITHDRAWALS_CLOSED_REASON).toBe(
      "Withdrawals aren't open yet. The wallet shows the balance we've recorded so far. No withdrawal was requested and no money was held for this request.",
    );
    expect(withdrawalAvailabilityRefusal(true)).toBeNull();
  });
});

describe("a retired destination", () => {
  it("leaves the offer, and a stored row answers disabled with the sentence", () => {
    // The type stays: a stored row has to type-check and no reader may answer undefined for it.
    expect(isDestinationType("stripe_connect")).toBe(true);
    expect(DESTINATION_CURRENCIES.stripe_connect).toBeNull();
    // It is not offered.
    expect(isRetiredDestination("stripe_connect")).toBe(true);
    expect(destinationCapabilities(today).map((entry) => entry.type)).not.toContain("stripe_connect");
    // A row a seller already saved answers disabled, with the sentence and no payout.
    const stored = destinationCapability("stripe_connect", today);
    expect(stored).toMatchObject({ type: "stripe_connect", payable: false });
    expect(stored?.reason).toBe(RETIRED_DESTINATION_SENTENCE);
    expect(payoutCapabilityRefusal("stripe_connect", today)).toBe(RETIRED_DESTINATION_SENTENCE);
    // Verbatim, because a seller reads it.
    expect(RETIRED_DESTINATION_SENTENCE).toBe(
      "Stripe isn't available for seller payouts here, so this account can't receive your money. If you have a balance waiting on it, a person has to move that money for you - contact support. Choose another destination to get paid.",
    );
  });

  it("offers no settlement window, and says why rather than leaving the cell empty", () => {
    expect(settlementWindowForType("stripe_connect")).toBeNull();
    expect(SETTLEMENT_WINDOW_REASON_BY_TYPE.stripe_connect).toBe(RETIRED_DESTINATION_SENTENCE);
  });
});

describe("one wallet, one key", () => {
  // The identifier a destination is keyed on is the rail's, not the seller's spelling. The
  // hash the caps sum over is taken from this function's output, so these are the values the
  // platform keys: a form that survives here is a form that can carry its own ceiling.
  it("drops the formatting a person types and keeps the number", () => {
    expect(canonicalIdentifierOf("vodafone", "010 1234 5678")).toBe("01012345678");
    expect(canonicalIdentifierOf("vodafone", "010-1234-5678")).toBe("01012345678");
    expect(canonicalIdentifierOf("vodafone", " 010 1234 5678 ")).toBe("01012345678");
    expect(canonicalIdentifierOf("vodafone", "010.1234.5678")).toBe("01012345678");
    expect(canonicalIdentifierOf("bank_wallet", "(010) 1234 5678")).toBe("01012345678");
    // A non-breaking space is what a copy-paste from a phone brings.
    expect(canonicalIdentifierOf("vodafone", "010\u00a01234\u00a05678")).toBe("01012345678");
    expect(canonicalIdentifierOf("post", "298 100 112 345 67")).toBe("29810011234567");
  });

  it("folds case only where the rail treats it as insignificant", () => {
    // An IBAN is upper case by ISO 13616, and the same account in lower case is one account.
    expect(canonicalIdentifierOf("bank_card", "eg38 0019 0005 0000 0000 2631 8000 2")).toBe(
      "EG380019000500000000263180002",
    );
    expect(canonicalIdentifierOf("paypal", "Seller@Example.Test")).toBe("seller@example.test");
    // A Stripe account id is case-sensitive: nothing is folded.
    expect(canonicalIdentifierOf("stripe_connect", "acct_AbCdEfGh")).toBe("acct_AbCdEfGh");
    // A cash-pickup number keeps its "+", which is part of the number and not formatting.
    expect(canonicalIdentifierOf("western_union", "+20 101 234 5678")).toBe("+201012345678");
  });

  it("accepts the formatted wallet number, so one wallet cannot be two rows of two keys", () => {
    // The refusal used to reject the spaced form, which left the caps' one-key invariant resting
    // on a regex in the route rather than on the key itself. Validation reads the canonical form
    // now, so what this platform accepts is what it keys.
    expect(destinationRefusal({ ...wallet, identifier: "010 1234 5678" })).toBeNull();
    expect(destinationRefusal({ ...wallet, identifier: "010-1234-5678" })).toBeNull();
    // Anything that is not a wallet number after the formatting is gone is still refused.
    expect(destinationRefusal({ ...wallet, identifier: "010 1234 567" })).toMatch(/11 digits/);
    expect(destinationRefusal({ ...wallet, identifier: "02012345678" })).toBeNull();
  });
});
