// Row 323: the three interceptors rejected a failed refresh differently. user-ui
// hands the caller the request's own 401 (pinned by refresh-waiters.spec.ts).
// The seller and admin interceptors handed it the refresh call's failure
// instead, so the same signed-out person got 400 or 403 from a console page and
// 401 from the storefront, and a page that switches on the status could not tell
// "signed out" from "the refresh endpoint refused us". Those two also released
// parked requests only on success: on failure the list was cleared and the
// promises behind it never settled.
//
// This drives the real seller and admin interceptors. Two requests get a 401
// while the refresh is in flight, the refresh fails, and both must reject with
// 401 - whatever status the refresh itself failed with.
//
// The requests go through `.direct`, which is the axios instance requestManager
// itself calls (`configuredAxiosInstance.direct({ url, ...config })`). The
// enhanced `.get` wrapper cannot be used here: requestManager reaches the
// instance through `await import('./axiosInstance')`, which jest refuses
// without --experimental-vm-modules, and its own retry loop would hand the
// caller its error instead of the interceptor's.
import axios from "axios";
import sellerInstance from "../../apps/seller-ui/src/utils/axiosInstance";
import adminInstance, { setLoggingOut } from "../../apps/admin-ui/src/utils/axiosInstance";

const unauthorized = (url: string) => {
  const error: any = new Error(`401 on ${url}`);
  error.config = { url, headers: {}, metadata: {} };
  error.response = { status: 401, data: { message: "Unauthorized" }, headers: {} };
  return error;
};

const refreshFailure = (status: number, data: Record<string, unknown>) => {
  const error: any = new Error(`refresh answered ${status}`);
  error.response = { status, data, headers: {} };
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

// Runs the scenario against one app's instance and returns what each request
// settled as, plus how many times the refresh was actually attempted.
const parkBehindFailedRefresh = async (instance: any, failure: unknown) => {
  let failRefresh: (reason: unknown) => void = () => {};
  const refreshGate = new Promise((_resolve, reject) => {
    failRefresh = reject;
  });
  const postSpy = jest.spyOn(axios, "post").mockReturnValue(refreshGate as any);

  // The instance answers 401 for everything, through its real response
  // interceptor.
  instance.defaults.adapter = async (config: any) => {
    throw unauthorized(String(config.url));
  };

  const lead = track(instance.direct.get("/inbox/api/list/1"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  // A second panel asking at the same time, which is what a real page does.
  const parked = track(instance.direct.get("/inbox/api/list/2"));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const refreshAttempts = postSpy.mock.calls.length;
  failRefresh(failure);
  await new Promise((resolve) => setTimeout(resolve, 200));
  postSpy.mockRestore();

  return { lead, parked, refreshAttempts };
};

beforeEach(() => {
  // handleLogout reads window.location, and both consoles navigate away from it.
  // /login keeps the seller on a public path and / keeps the admin one on "/".
  (global as any).window = { location: { pathname: "/login" } };
  // The refresh failure is logged by both interceptors; keep the run readable.
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  // admin's interceptor skips the refresh once it has logged out, and that flag
  // outlives a single test.
  setLoggingOut(false);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("seller-ui interceptor", () => {
  it("rejects the request and everything parked behind it with the original 401 when the refresh has no cookie (400)", async () => {
    const { lead, parked, refreshAttempts } = await parkBehindFailedRefresh(
      sellerInstance,
      refreshFailure(400, { message: "No refresh token provided" }),
    );

    // Only the lead request may have started a refresh: if the second one had
    // started its own, it never parked and this test would prove nothing.
    expect(refreshAttempts).toBe(1);
    expect(lead.outcome).toBe("rejected");
    expect(parked.outcome).toBe("rejected");
    expect(lead.status).toBe(401);
    expect(parked.status).toBe(401);
  });

  it("rejects the request and everything parked behind it with the original 401 when the refresh is refused (403)", async () => {
    const { lead, parked, refreshAttempts } = await parkBehindFailedRefresh(
      sellerInstance,
      refreshFailure(403, { message: "Refresh token belongs to another role" }),
    );

    expect(refreshAttempts).toBe(1);
    expect(lead.outcome).toBe("rejected");
    expect(parked.outcome).toBe("rejected");
    expect(lead.status).toBe(401);
    expect(parked.status).toBe(401);
  });
});

describe("admin-ui interceptor", () => {
  beforeEach(() => {
    (global as any).window = { location: { pathname: "/" } };
  });

  it("rejects the request and everything parked behind it with the original 401 when the refresh has no cookie (400)", async () => {
    const { lead, parked, refreshAttempts } = await parkBehindFailedRefresh(
      adminInstance,
      refreshFailure(400, { message: "No refresh token provided" }),
    );

    expect(refreshAttempts).toBe(1);
    expect(lead.outcome).toBe("rejected");
    expect(parked.outcome).toBe("rejected");
    expect(lead.status).toBe(401);
    expect(parked.status).toBe(401);
  });

  it("rejects the request and everything parked behind it with the original 401 when the refresh is refused (403)", async () => {
    const { lead, parked, refreshAttempts } = await parkBehindFailedRefresh(
      adminInstance,
      refreshFailure(403, { message: "Refresh token belongs to another role" }),
    );

    expect(refreshAttempts).toBe(1);
    expect(lead.outcome).toBe("rejected");
    expect(parked.outcome).toBe("rejected");
    expect(lead.status).toBe(401);
    expect(parked.status).toBe(401);
  });
});
