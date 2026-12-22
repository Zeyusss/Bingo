/** @jest-environment jsdom */
// The withdrawals page renders the reason a read failed - the panel states the condition and the
// countdown - and the response interceptor raised its own toast for the same failure on top of it.
// Three reads failed on the load the row was filed from, three toasts stacked from the bottom edge,
// each one saying something the page already said.
//
// The interceptor already had a `quiet` flag, but only the 5xx branch read it; the 429 branch kept
// its own lines on purpose, and every failure in that load was a 429. So the flag has to be read
// there too, and this case holds both directions: a quiet 429 says nothing, an unquiet one still
// does. The second assertion is the control - without it, a harness that never reached the branch
// would pass the first one and prove nothing.
//
// A 429 is where the row lived; a 5xx on a quiet request is already covered by
// buyer-admin-5xx-toast-sentence.spec.ts and is not repeated here.
import sellerClient, { setToastFunction } from "../../apps/seller-ui/src/utils/axiosInstance";

const toasts: Array<{ message: string; type: string }> = [];
setToastFunction(((message: string, type: string) => toasts.push({ message, type })) as any);

const refusal = (extra: any = {}) => {
  const error: any = new Error("429");
  error.config = { url: "/order/api/seller/withdrawals", method: "get", headers: {}, metadata: {}, ...extra };
  error.response = {
    status: 429,
    data: { message: "You have tried to withdraw ten times this hour. Wait an hour before trying again." },
    headers: {},
  };
  return error;
};

const fail = (error: any) =>
  (sellerClient as any).interceptors.response.handlers[0].rejected(error);

beforeEach(() => {
  toasts.length = 0;
});

describe("the seller 429 toast", () => {
  it("says nothing for a quiet request, because the page states the reason itself", async () => {
    await expect(fail(refusal({ quiet: true }))).rejects.toBeTruthy();
    expect(toasts).toEqual([]);
  });

  it("still says the route's sentence when the request is not quiet", async () => {
    await expect(fail(refusal())).rejects.toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual([
      "You have tried to withdraw ten times this hour. Wait an hour before trying again.",
    ]);
  });
});
