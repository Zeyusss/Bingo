// The toast path, for the refusal that must not be answered with a retry prompt.
//
// `errorToastText` returned the caller's fallback whenever the body carried no usable sentence, and
// every money surface's fallback says "Try again in a moment" - the one action a dead end cannot
// clear. These three cases pin the branch and both of its neighbours.
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";
import { errorToastText, markToastShown } from "../../apps/seller-ui/src/utils/error-toast";

const withBody = (body: Record<string, unknown>) => ({ response: { data: body } });

it("answers a dead-end code that wrote no sentence with the package's sentence", () => {
  expect(errorToastText(withBody({ code: "RECORD_UNREADABLE" }), "Try again in a moment.")).toBe(
    RECORD_UNREADABLE_MESSAGE,
  );
  expect(errorToastText(withBody({ code: " WALLET_FIGURES_UNREADABLE " }), "Try again in a moment.")).toBe(
    RECORD_UNREADABLE_MESSAGE,
  );
});

it("stays silent when the interceptor already toasted the same answer", () => {
  const toasted: any = withBody({ code: "RECORD_UNREADABLE" });
  markToastShown(toasted);
  expect(errorToastText(toasted, "Try again in a moment.")).toBeNull();
});

it("keeps the caller's fallback for a code a retry can clear, and for no code", () => {
  expect(errorToastText(withBody({ code: "RATE_LIMITED" }), "Try again in a moment.")).toBe(
    "Try again in a moment.",
  );
  expect(errorToastText(withBody({}), "Try again in a moment.")).toBe("Try again in a moment.");
});
