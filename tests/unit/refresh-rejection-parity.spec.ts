// Row 323: the three interceptors rejected a failed refresh differently, and
// what a page saw decided whether it signed the person out. user-ui hands the
// caller the request's own 401. The seller and admin consoles handed it the
// refresh call's failure, so a refresh answered 400 (no refresh cookie) reached
// a console page as 400 - and their parked follow-on requests, which carried a
// resolve only, never settled at all.
//
// The fix has two halves, and the split between them is the point:
//
// * A REFUSAL (400/401: no refresh cookie, invalid, expired, revoked) ends the
//   session. The lead request and everything parked behind it fail as a 401,
//   which is the status a page signs someone out on, and the console navigates
//   to its login route.
// * A NON-REFUSAL (500, a timeout, a lost connection, the CSRF guard's 403) did
//   not answer the question, so the session stays - row 285's rule. Nothing may
//   look like an authentication failure there: admin's dashboard guard and
//   seller's useSeller hook send a 400/401 straight to /login, so rejecting with
//   the request's own 401 would bounce a signed-in person to the login screen
//   mid-task over a blip. Those requests fail with the refresh's own failure.
//
// This drives the real seller and admin interceptors. The requests go through
// `.direct`, which is the axios instance requestManager itself calls
// (`configuredAxiosInstance.direct({ url, ...config })`): the enhanced `.get`
// wrapper cannot be used here, because requestManager reaches the instance
// through `await import('./axiosInstance')`, which jest refuses without
// --experimental-vm-modules.
import axios from "axios";
import sellerInstance from "../../apps/seller-ui/src/utils/axiosInstance";
import { requestManager as sellerRequestManager } from "../../apps/seller-ui/src/utils/requestManager";
import adminInstance, { setLoggingOut } from "../../apps/admin-ui/src/utils/axiosInstance";
import { requestManager as adminRequestManager } from "../../apps/admin-ui/src/utils/requestManager";

const unauthorized = (url: string) => {
  const error: any = new Error(`401 on ${url}`);
  error.config = { url, headers: {}, metadata: {} };
  error.response = { status: 401, data: { message: "Unauthorized" }, headers: {} };
  return error;
};

const refreshRefusal = (status: number, data: Record<string, unknown>) => {
  const error: any = new Error(`refresh answered ${status}`);
  error.response = { status, data, headers: {} };
  return error;
};

// What a dropped connection or a gateway timeout looks like: the call threw and
// nothing answered, so there is no response at all.
const refreshTimeout = () => {
  const error: any = new Error("timeout of 30000ms exceeded");
  error.code = "ECONNABORTED";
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

// Two requests get a 401 while the refresh is in flight, then the refresh fails
// with `failure`. Returns what each request settled as, whether the app signed
// the person out (it clears its request manager and navigates), and how many
// times the refresh was attempted.
const parkBehindFailedRefresh = async (
  instance: any,
  manager: any,
  failure: unknown,
) => {
  const clearSpy = jest.spyOn(manager, "clear");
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

  return {
    lead,
    parked,
    refreshAttempts,
    cleared: clearSpy.mock.calls.length > 0,
    navigatedTo: (global as any).window.location.href,
  };
};

beforeEach(() => {
  // A signed-in console page, so a sign-out really has somewhere to navigate to.
  (global as any).window = { location: { pathname: "/dashboard" } };
  // Both interceptors log the refresh failure; keep the run readable.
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
  it("signs the seller out when the refresh is refused: both requests fail as 401 and the page goes to /login", async () => {
    const result = await parkBehindFailedRefresh(
      sellerInstance,
      sellerRequestManager,
      refreshRefusal(400, { message: "No refresh token provided" }),
    );

    // Only the lead request may have started a refresh: if the second one had
    // started its own, it never parked and this test would prove nothing.
    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    expect(result.lead.status).toBe(401);
    expect(result.parked.status).toBe(401);
    expect(result.cleared).toBe(true);
    expect(result.navigatedTo).toBe("/login");
  });

  it("keeps the seller signed in when the CSRF guard refused the refresh (403)", async () => {
    const result = await parkBehindFailedRefresh(
      sellerInstance,
      sellerRequestManager,
      refreshRefusal(403, { message: "Refresh token belongs to another role" }),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    // Not a 401: nothing on the page may read this as an authentication failure.
    expect(result.lead.status).toBe(403);
    expect(result.parked.status).toBe(403);
    expect(result.cleared).toBe(false);
    expect(result.navigatedTo).toBeUndefined();
  });

  it("keeps the seller signed in when the refresh endpoint failed (500)", async () => {
    const result = await parkBehindFailedRefresh(
      sellerInstance,
      sellerRequestManager,
      refreshRefusal(500, { message: "Internal server error" }),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    expect(result.lead.status).toBe(500);
    expect(result.parked.status).toBe(500);
    expect(result.cleared).toBe(false);
    expect(result.navigatedTo).toBeUndefined();
  });

  it("keeps the seller signed in when the refresh timed out and nothing answered", async () => {
    const result = await parkBehindFailedRefresh(
      sellerInstance,
      sellerRequestManager,
      refreshTimeout(),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    // No response at all, and in particular no status a guard reads as a 401.
    expect(result.lead.status).toBeUndefined();
    expect(result.parked.status).toBeUndefined();
    expect(result.cleared).toBe(false);
    expect(result.navigatedTo).toBeUndefined();
  });
});

describe("admin-ui interceptor", () => {
  it("signs the admin out when the refresh is refused: both requests fail as 401 and the page goes to /", async () => {
    const result = await parkBehindFailedRefresh(
      adminInstance,
      adminRequestManager,
      refreshRefusal(400, { message: "No refresh token provided" }),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    expect(result.lead.status).toBe(401);
    expect(result.parked.status).toBe(401);
    expect(result.cleared).toBe(true);
    expect(result.navigatedTo).toBe("/");
  });

  it("keeps the admin signed in when the CSRF guard refused the refresh (403)", async () => {
    const result = await parkBehindFailedRefresh(
      adminInstance,
      adminRequestManager,
      refreshRefusal(403, { message: "Refresh token belongs to another role" }),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    expect(result.lead.status).toBe(403);
    expect(result.parked.status).toBe(403);
    expect(result.cleared).toBe(false);
    expect(result.navigatedTo).toBeUndefined();
  });

  it("keeps the admin signed in when the refresh endpoint failed (500)", async () => {
    const result = await parkBehindFailedRefresh(
      adminInstance,
      adminRequestManager,
      refreshRefusal(500, { message: "Internal server error" }),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    expect(result.lead.status).toBe(500);
    expect(result.parked.status).toBe(500);
    expect(result.cleared).toBe(false);
    expect(result.navigatedTo).toBeUndefined();
  });

  it("keeps the admin signed in when the refresh timed out and nothing answered", async () => {
    const result = await parkBehindFailedRefresh(
      adminInstance,
      adminRequestManager,
      refreshTimeout(),
    );

    expect(result.refreshAttempts).toBe(1);
    expect(result.lead.outcome).toBe("rejected");
    expect(result.parked.outcome).toBe("rejected");
    expect(result.lead.status).toBeUndefined();
    expect(result.parked.status).toBeUndefined();
    expect(result.cleared).toBe(false);
    expect(result.navigatedTo).toBeUndefined();
  });
});
