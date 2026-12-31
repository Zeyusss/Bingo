// The two surfaces that had no dead-end branch at all: the archive control on the withdrawals page
// and the two Stripe calls on the payments page. Both read `err?.response?.data?.message` and fell
// back to a line containing "Try again in a moment", so a dead end on either was answered with the
// one action that cannot clear it. They now share the reading the rest of the app uses.
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import { refusalSentenceOf } from "../../apps/seller-ui/src/utils/refusal";

const withBody = (body: Record<string, unknown>) => ({ response: { data: body } });

it("the archive control prints the package's sentence for a dead end that wrote none", () => {
  // The sentence the control shows is `refusalSentenceOf(caught, "This destination could not be
  // archived.")`, so the fallback is the one it used to print for every failure.
  expect(refusalSentenceOf(withBody({ code: "RECORD_UNREADABLE" }), "This destination could not be archived.")).toBe(
    RECORD_UNREADABLE_MESSAGE,
  );
  expect(
    refusalSentenceOf(withBody({ code: "RECORD_UNREADABLE", message: "This destination is the last one on that rail." }), "This destination could not be archived."),
  ).toBe("This destination is the last one on that rail.");
});

it("the payments page prints it for both of its calls", () => {
  for (const fallback of [
    "Could not read the Stripe status for this shop. Try again in a moment.",
    "Could not open the Stripe setup. Try again in a moment.",
  ]) {
    expect(refusalSentenceOf(withBody({ code: "WALLET_FIGURES_UNREADABLE" }), fallback)).toBe(
      RECORD_UNREADABLE_MESSAGE,
    );
    expect(refusalSentenceOf(withBody({ code: "STRIPE_DOWN" }), fallback)).toBe(fallback);
  }
});
