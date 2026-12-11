// Why this file sits beside withdrawal-ceiling.spec.ts instead of inside it.
//
// The rule is that a cap sentence never prints the same amount twice: when the figure the
// seller can use is the limit itself, the line names the limit instead of restating it. On the
// shipped caps the day's cap and the per-request cap are both 60,000, so a full day is caught
// by the per-request branch first, and the daily and monthly coincident states cannot be
// reached from the module's public input at all. The monthly one is narrower still: the month's
// cap only binds while it is below the day's, so it exists only in a configuration the app does
// not ship.
//
// That is a coincidence of configuration, not a property of the code. Lower the day's cap or
// raise the per-request cap and the daily state is live; the month's is live as soon as its cap
// drops below the day's. Neither would have a case standing on it, and the guard that keeps
// them to one figure is the same function the per-request branch calls.
//
// So this file mocks the caps to put the day below the per-request cap, and pins the two states
// that cannot be reached otherwise. It is not a duplicate of the coincident case in
// withdrawal-ceiling.spec.ts: that one pins the per-request branch, this one pins the daily and
// monthly branches. Delete it only if the caps change so that the state becomes reachable in
// the main spec.
import { withdrawalCeiling } from "@packages/utils/seller-withdrawal-ceiling";
import { WALLET_CAP_MINOR } from "@packages/utils/seller-withdrawal";

jest.mock("@packages/utils/seller-withdrawal", () => {
  const actual = jest.requireActual("@packages/utils/seller-withdrawal");
  return {
    ...actual,
    // The per-request cap above the day's, which the shipped config does not have.
    WALLET_CAP_MINOR: {
      perTransaction: 50_000 * 100,
      perDay: 20_000 * 100,
      perMonth: 100_000 * 100,
    },
  };
});

// Minor units throughout: 100 minor is one pound.
const EGP = 100;

beforeEach(() => {
  // Writable on purpose, so a case can put its own cap on the branch under test. The module
  // reads these at call time, so a property write is enough; it holds this same object.
  const caps = WALLET_CAP_MINOR as { perTransaction: number; perDay: number; perMonth: number };
  caps.perTransaction = 50_000 * EGP;
  caps.perDay = 20_000 * EGP;
  caps.perMonth = 100_000 * EGP;
});

it("refuses past the daily cap when nothing has been paid against the day", () => {
  // A full day against a higher per-request cap: the day is what binds, and the figure the
  // seller can use is the whole of it. The hint names it once. The refusal names it twice on
  // purpose: the cap is what the request would go past, and 20,000 is also what it may ask for,
  // which is consistent because asking exactly the cap is allowed.
  const ceiling = withdrawalCeiling({
    issuer: "vodafone",
    availableMinor: 200_000 * EGP,
    remainingTodayMinor: WALLET_CAP_MINOR.perDay,
    remainingThisMonthMinor: WALLET_CAP_MINOR.perMonth,
  });

  expect(ceiling.ceilingMinor).toBe(20_000 * EGP);
  expect(ceiling.binding).toBe("daily");
  expect(ceiling.sentence).toBe(
    "You can withdraw up to 20,000.00 EGP right now, which is this account's daily cap.",
  );
  expect(ceiling.refusal).toBe(
    "That would take you past this account's 20,000.00 EGP daily cap. You can ask for up to 20,000.00 EGP right now.",
  );
  // The hint carries the amount once, which is the rule this file exists for. The refusal is
  // two sentences and carries it in each: the cap it would go past, then what may be asked.
  expect(ceiling.sentence.split("20,000.00")).toHaveLength(2);
  expect(ceiling.refusal.split("20,000.00")).toHaveLength(3);
  for (const line of [ceiling.sentence, ceiling.refusal]) {
    expect({ line, saysNumber: line.includes("number") }).toEqual({ line, saysNumber: false });
  }
});

it("refuses past the monthly cap when nothing has been paid against the month", () => {
  // The month's cap below the day's is the only shape in which this state exists: the day can
  // be full and the month still be what binds.
  const caps = WALLET_CAP_MINOR as { perMonth: number };
  caps.perMonth = 10_000 * EGP;

  const ceiling = withdrawalCeiling({
    issuer: "orange",
    availableMinor: 200_000 * EGP,
    remainingTodayMinor: WALLET_CAP_MINOR.perDay,
    remainingThisMonthMinor: 10_000 * EGP,
  });

  expect(ceiling.ceilingMinor).toBe(10_000 * EGP);
  expect(ceiling.binding).toBe("monthly");
  expect(ceiling.sentence).toBe(
    "You can withdraw up to 10,000.00 EGP right now, which is this account's monthly cap.",
  );
  expect(ceiling.refusal).toBe(
    "That would take you past this account's 10,000.00 EGP monthly cap. You can ask for up to 10,000.00 EGP right now.",
  );
  expect(ceiling.sentence.split("10,000.00")).toHaveLength(2);
  expect(ceiling.refusal.split("10,000.00")).toHaveLength(3);
  for (const line of [ceiling.sentence, ceiling.refusal]) {
    expect({ line, saysNumber: line.includes("number") }).toEqual({ line, saysNumber: false });
  }
});
