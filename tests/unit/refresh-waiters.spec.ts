// When a request gets a 401 the interceptor tries to refresh, and any other 401
// that arrives while that refresh is running waits for it. Those parked requests
// used to be released only on success: on failure the list was cleared and their
// promises never settled, so a signed-out buyer sat on a spinner forever. The
// lead request's rejection was correct and did not help, because the parked ones
// never reached their own error path.
//
// This drives the real interceptor: two requests get a 401 while the refresh is
// in flight, the refresh fails, and both must reject.
jest.mock("react-hot-toast", () => ({
  toast: { error: jest.fn(), loading: jest.fn() },
}));
jest.mock("../../apps/user-ui/src/utils/redirect", () => ({
  runRedirectToLogin: jest.fn(),
}));
jest.mock("../../apps/user-ui/src/store", () => ({
  useStore: { getState: () => ({ clearSessionData: jest.fn() }) },
}));

import axios from "axios";
import instance from "../../apps/user-ui/src/utils/axiosInstance";

const unauthorized = (url: string) => {
  const error: any = new Error(`401 on ${url}`);
  error.config = { url, headers: {}, metadata: {} };
  error.response = { status: 401, data: { message: "Unauthorized" }, headers: {} };
  return error;
};

const track = (promise: Promise<unknown>) => {
  const state: { outcome: string; status?: number } = { outcome: "pending" };
  // Attach immediately: a rejection nobody listens to is reported as an
  // unhandled rejection, which would hide what this test is checking.
  promise.then(
    () => (state.outcome = "resolved"),
    (error: any) => {
      state.outcome = "rejected";
      state.status = error?.response?.status;
    },
  );
  return state;
};

beforeAll(() => {
  // handleLogout reads window.location on a protected route; /login keeps this
  // test on the public path so nothing tries to navigate.
  (global as any).window = { location: { pathname: "/login" } };
});

it("rejects every request parked behind a refresh that fails", async () => {
  // The refresh is held open so the second request really parks behind it, then
  // it fails the way a missing refresh cookie makes it fail.
  let failRefresh: (reason: unknown) => void = () => {};
  const refreshGate = new Promise((_resolve, reject) => {
    failRefresh = reject;
  });
  const postSpy = jest.spyOn(axios, "post").mockReturnValue(refreshGate as any);

  // The instance answers 401 for everything, through the real response
  // interceptor.
  (instance.defaults as any).adapter = async (config: any) => {
    throw unauthorized(String(config.url));
  };

  const lead = track(instance.get("/order/api/get-order-details/1"));
  // A second panel asking at the same time, which is what a real page does.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const parked = track(instance.get("/order/api/get-order-details/2"));
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Only the lead request may have started a refresh: if the second one had
  // started its own, it never parked and this test would prove nothing.
  expect(postSpy).toHaveBeenCalledTimes(1);

  const refreshFailure: any = new Error("400 no refresh token");
  refreshFailure.response = { status: 400, data: { message: "No refresh token provided" } };
  failRefresh(refreshFailure);
  await new Promise((resolve) => setTimeout(resolve, 200));

  // Both settle. A parked promise that never settles is the bug this pins.
  expect(lead.outcome).toBe("rejected");
  expect(parked.outcome).toBe("rejected");

  // And each rejects with its OWN request's status, not the refresh's 400. The
  // order page chooses "sign in to see this order" over "we could not load this
  // order" from that number, so a waiter rejecting with refreshError would put
  // a signed-out buyer on the failure panel while this test stayed green.
  expect(lead.status).toBe(401);
  expect(parked.status).toBe(401);
});
