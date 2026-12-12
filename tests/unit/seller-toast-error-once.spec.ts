// One failure says one thing. The interceptor toasts a 5xx (and a 429) for the seller app and
// marks the answer it toasted; a page that catches the same failure has to know that, or it
// stacks its own message under the interceptor's - which is what every seller page did before
// this helper existed, on nine call sites across four pages.
//
// These pin the three answers a page can get, so a page that calls this helper is done: the
// route's sentence, its own fallback, or nothing.
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  toast: { error: jest.fn(), success: jest.fn() },
}));

import { toast } from "react-hot-toast";
import { markToastShown, toastErrorOnce } from "apps/seller-ui/src/utils/error-toast";

const toastError = (toast as any).error as jest.Mock;

const answer = (status: number, message?: unknown) => {
  const error: any = new Error("request failed");
  error.response = { status, data: message === undefined ? {} : { message }, headers: {} };
  return error;
};

beforeEach(() => jest.clearAllMocks());

describe("toastErrorOnce", () => {
  it("says nothing when the interceptor already toasted this answer", () => {
    const error = answer(500, "Internal Server Error");
    markToastShown(error);

    toastErrorOnce(error, "Could not update the notification");

    expect(toastError).not.toHaveBeenCalled();
  });

  it("says the route's own sentence when the interceptor stayed quiet", () => {
    toastErrorOnce(answer(400, "That code has already been used."), "Could not delete the discount code");

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("That code has already been used.");
  });

  it("falls back to the page's own line when the answer carries no sentence", () => {
    for (const message of [undefined, "", "   ", 42, { a: 1 }]) {
      jest.clearAllMocks();
      toastErrorOnce(answer(400, message), "Failed to create product");
      expect(toastError).toHaveBeenCalledWith("Failed to create product");
    }
  });

  it("gives a page its own line, not the log line, on a second 5xx inside the window", () => {
    // The interceptor toasts one 5xx per eight seconds and marks only the answer it toasted, so
    // the second one arrives at a page unmarked, carrying the middleware's own sentence. The
    // page is the only owner of that answer, and what it owns is its fallback - not
    // "Internal Server Error", which is true and tells a seller nothing they can act on.
    for (const generic of ["Internal Server Error", "Internal server error", "Database error", "Service unavailable"]) {
      jest.clearAllMocks();
      toastErrorOnce(answer(500, generic), "Could not update the notification");
      expect(toastError).toHaveBeenCalledWith("Could not update the notification");
    }
  });

  it("still shows a route's own 5xx sentence on that second answer", () => {
    // The filter is the package's list, not "any 5xx": a sentence the route wrote for a seller
    // is the answer, and the window has nothing to do with it.
    toastErrorOnce(answer(500, "The order is already shipped and cannot be cancelled."), "Could not update");

    expect(toastError).toHaveBeenCalledWith("The order is already shipped and cannot be cancelled.");
  });

  it("still answers an error that never reached the server", () => {
    // A network failure has no response at all; the page is the only owner of the message.
    toastErrorOnce(new Error("Network Error"), "Upload failed");

    expect(toastError).toHaveBeenCalledWith("Upload failed");
  });
});
