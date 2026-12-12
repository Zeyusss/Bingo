/** @jest-environment jsdom */
// The buyer's and the admin's 5xx toast said one fixed line for every failure and never read the
// body, so a route's own sentence ("That order has already shipped.") never reached the person.
// The seller's arm had the opposite fault and was fixed in #1587: it printed the error handler's
// catch-all ("Internal Server Error"). Same predicate, other direction.
//
// What each app now does on a 5xx, asserted on the real response interceptor:
//   - a sentence the route wrote (a non-blank string that is not one of the package's catch-alls)
//     is the toast;
//   - otherwise the app's own line, which on a write says nothing was confirmed instead of
//     promising that trying again is safe, because the write may have landed with only its answer
//     lost. The read/write split is canRetryMethod, the rule the retries in the same files use;
//   - a quiet request still says nothing.
// A 429 is not touched: neither app's 429 arm reads the body, and that is a separate row.
jest.mock("react-hot-toast", () => ({
  toast: { error: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("../../apps/user-ui/src/utils/redirect", () => ({ runRedirectToLogin: jest.fn() }));
jest.mock("../../apps/user-ui/src/store", () => ({
  useStore: { getState: () => ({ clearSessionData: jest.fn() }) },
}));

import { toast } from "react-hot-toast";
import buyerClient from "../../apps/user-ui/src/utils/axiosInstance";
import adminClient, { setToastFunction } from "../../apps/admin-ui/src/utils/axiosInstance";

const READ = "The server had a problem with that request. Try again in a moment.";
const WRITE =
  "The server had a problem with that request. Nothing was confirmed, so check before sending it again.";
const SENTENCE = "That order has already shipped, so it cannot be cancelled.";

const adminToasts: Array<{ message: string; type: string }> = [];
setToastFunction(((message: string, type: string) => adminToasts.push({ message, type })) as any);

const answer = (status: number, body: unknown, method = "get", extra: any = {}) => {
  const error: any = new Error(`${status}`);
  error.config = { url: "/x", method, headers: {}, metadata: {}, ...extra };
  error.response = { status, data: body, headers: {} };
  return error;
};

type Seen = () => string[];
const apps: Array<[string, any, Seen]> = [
  [
    "buyer",
    buyerClient,
    () => (toast.error as jest.Mock).mock.calls.map((call) => String(call[0])),
  ],
  ["admin", adminClient, () => adminToasts.map((t) => t.message)],
];

beforeEach(() => {
  jest.clearAllMocks();
  adminToasts.length = 0;
});

for (const [app, client, seen] of apps) {
  const fail = (error: any) => (client as any).interceptors.response.handlers[0].rejected(error);

  describe(`${app}: the 5xx toast`, () => {
    it("shows a sentence the route wrote, on a read and on a write", async () => {
      await expect(fail(answer(500, { message: SENTENCE }, "get"))).rejects.toBeTruthy();
      await expect(fail(answer(500, { message: SENTENCE }, "post"))).rejects.toBeTruthy();
      expect(seen()).toEqual([SENTENCE, SENTENCE]);
    });

    for (const generic of ["Internal Server Error", "Internal server error", "Database error", "Service unavailable"]) {
      it(`says its own read line, not "${generic}"`, async () => {
        await expect(fail(answer(500, { message: generic }, "get"))).rejects.toBeTruthy();
        expect(seen()).toEqual([READ]);
      });
    }

    it("tells a write that nothing was confirmed, not to try again in a moment", async () => {
      for (const method of ["post", "put", "patch", "delete"]) {
        adminToasts.length = 0;
        (toast.error as jest.Mock).mockClear();
        await expect(fail(answer(500, { message: "Internal Server Error" }, method))).rejects.toBeTruthy();
        expect({ method, seen: seen() }).toEqual({ method, seen: [WRITE] });
      }
    });

    it("falls back when the message is not a string or is blank", async () => {
      await expect(fail(answer(500, { message: { nested: true } }, "get"))).rejects.toBeTruthy();
      await expect(fail(answer(500, { message: "   " }, "get"))).rejects.toBeTruthy();
      await expect(fail(answer(500, {}, "get"))).rejects.toBeTruthy();
      expect(seen()).toEqual([READ, READ, READ]);
    });

    it("says nothing for a quiet request", async () => {
      await expect(fail(answer(500, { message: SENTENCE }, "get", { quiet: true }))).rejects.toBeTruthy();
      expect(seen()).toEqual([]);
    });
  });
}
