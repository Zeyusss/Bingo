// Measured on the live stack: sixteen POSTs to /api/refresh-token across five page
// loads, one 201 and fifteen 400s. The 400s were not transients. "No refresh token
// provided" is the same answer to the same question, and every request that arrived
// after the first got it because it asked again.
//
// A page load may therefore ask at most once, in both directions:
//
// * When the refresh WORKS, the parked requests' replays are their retry. A replay
//   that is refused again must not start a refresh of its own - that is the ten-POST
//   page load, nine of them guaranteed to fail because the first consumed the cookie.
// * When the refresh is REFUSED, the page has been answered. Later requests fail as
//   401 without asking again until the document reloads.
//
// This drives the real seller interceptor. The requests go through `.direct`, the
// same way refresh-rejection-parity.spec.ts does, because the enhanced `.get`
// wrapper reaches requestManager through `await import`, which jest refuses without
// --experimental-vm-modules.
import axios from "axios";
import sellerInstance from "../../apps/seller-ui/src/utils/axiosInstance";

// The error carries the REAL request config axios handed the adapter. A hand-built config object
// would take the `_retry` mark and leave the request's own config unmarked, so the replay would ask
// for a refresh again and the page would loop instead of stopping.
const unauthorized = (config: any) => {
  const error: any = new Error(`401 on ${config?.url}`);
  error.config = config;
  error.response = { status: 401, data: { message: "Unauthorized" }, headers: {} };
  return error;
};

// What the server answers when the cookie the refresh needed is already gone.
const refreshRefusal = () => {
  const error: any = new Error("refresh answered 400");
  error.response = { status: 400, data: { message: "No refresh token provided" }, headers: {} };
  return error;
};

const track = (promise: Promise<unknown>) => {
  const state: { outcome: string; status?: number } = { outcome: "pending" };
  promise.then(
    () => (state.outcome = "resolved"),
    (error: any) => {
      state.outcome = "rejected";
      state.status = error?.response?.status;
    },
  );
  return state;
};


beforeEach(() => {
  (global as any).window = { location: { pathname: "/dashboard" } };
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  // Every page request is refused for want of a session.
  sellerInstance.defaults.adapter = async (config: any) => {
    throw unauthorized(config);
  };
});

afterEach(() => {
  jest.restoreAllMocks();
});

// Order matters: the second case leaves the interceptor remembering, for the life of
// the document, that a refresh was refused. That memory is the behaviour it checks, so
// it runs last rather than being reset through a hook that would only exist for tests.
// One page, one load, and the two ways it used to ask over and over. The cases run in sequence
// because the interceptor remembers, for the life of the document, that it has already refreshed -
// which is the behaviour under test rather than an accident of the module being shared.
describe("one refresh per page load", () => {
  it("asks once however many requests the page fires, including the ones parked behind it", async () => {
    const realNow = Date.now;
    let clock = realNow();
    jest.spyOn(Date, "now").mockImplementation(() => clock);

    // Phase 1: the refresh works, and every replay is refused again because this fixture has no
    // session at all. The parked request's replay must not start a refresh of its own.
    const postSpy = jest.spyOn(axios, "post").mockResolvedValue({ status: 201, data: {} } as any);

    const lead = track(sellerInstance.direct.get("/withdrawals/api/seller/payouts"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const parked = track(sellerInstance.direct.get("/withdrawals/api/seller/balance"));
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(postSpy.mock.calls.length).toBe(1);
    expect(lead.outcome).toBe("rejected");
    expect(parked.outcome).toBe("rejected");
    expect(lead.status).toBe(401);
    expect(parked.status).toBe(401);

    // A third request in the same window does not ask either.
    const third = track(sellerInstance.direct.get("/orders/api/seller/orders"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(postSpy.mock.calls.length).toBe(1);
    expect(third.status).toBe(401);

    // Phase 2: past the quiet window, a refresh is refused. That attempt is one POST, and the
    // requests that arrive while it is in flight park behind it rather than starting their own.
    clock += 10_000;
    let refuse: (reason: unknown) => void = () => undefined;
    const gate = new Promise((_resolve, reject) => {
      refuse = reject;
    });
    postSpy.mockReturnValue(gate as any);
    const afterWindow = track(sellerInstance.direct.get("/dashboard/api/seller/analytics"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const alongside = track(sellerInstance.direct.get("/orders/api/seller/orders"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(postSpy.mock.calls.length).toBe(2);
    refuse(refreshRefusal());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(postSpy.mock.calls.length).toBe(2);
    expect(afterWindow.status).toBe(401);
    expect(alongside.status).toBe(401);

    // Phase 3: the mark on a parked replay, with the replay genuinely parked. The refresh is
    // gated so the second request really waits behind it, and the replays are gated so their 401s
    // land after the window has closed - which is the only arrangement where the window cannot
    // answer them and the mark is the whole of the protection. Remove the mark and this posts
    // twice.
    clock += 10_000;
    let releaseRefresh: () => void = () => undefined;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let releaseReplay: () => void = () => undefined;
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    let calls = 0;
    sellerInstance.defaults.adapter = async (config: any) => {
      calls += 1;
      // Calls 1 and 2 are the lead and the request that parks behind the refresh; anything after
      // that is a replay, and a replay waits until the clock has moved past the window.
      if (calls > 2) await replayGate;
      throw unauthorized(config);
    };
    postSpy.mockReturnValue(refreshGate.then(() => ({ status: 201, data: {} })) as any);

    const slowLead = track(sellerInstance.direct.get("/withdrawals/api/seller/payouts"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const slowParked = track(sellerInstance.direct.get("/withdrawals/api/seller/balance"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The second request parked: one POST so far, and it is still in flight.
    expect(postSpy.mock.calls.length).toBe(3);
    expect(calls).toBe(2);

    releaseRefresh(); // the refresh resolves, and both requests replay into the gate
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(4);

    clock += 10_000; // the replays' 401s arrive after the window has closed
    releaseReplay();
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(postSpy.mock.calls.length).toBe(3);
    expect(slowLead.status).toBe(401);
    expect(slowParked.status).toBe(401);

    jest.spyOn(Date, "now").mockRestore();
  });
});

// The window sits below the sign-out branches, and this is why: a dead account has to be signed out
// on the first answer, not five seconds later because a refresh happened to succeed just before.
describe("a refusal that ends the session inside the refresh window", () => {
  it("still signs the seller out when the account is suspended", async () => {
    const realNow = Date.now;
    // Ahead of the module's own record from the case above: this file shares one module instance,
    // and a clock behind the last refresh would look like a refresh in flight.
    const clock = realNow() + 60_000;
    jest.spyOn(Date, "now").mockImplementation(() => clock);

    // A refresh that works, so the window is open for the next five seconds.
    const postSpy = jest.spyOn(axios, "post").mockResolvedValue({ status: 201, data: {} } as any);
    const first = track(sellerInstance.direct.get("/dashboard/api/seller/analytics"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(first.outcome).toBe("rejected");

    // Now a 401 that says the account is gone, inside that window.
    sellerInstance.defaults.adapter = async (config: any) => {
      const error: any = new Error("401 suspended");
      error.config = config;
      error.response = { status: 401, data: { message: "Your account has been suspended." }, headers: {} };
      throw error;
    };
    (global as any).window = { location: { pathname: "/dashboard" } };
    const suspended = track(sellerInstance.direct.get("/orders/api/seller/orders"));
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(suspended.status).toBe(401);
    expect(postSpy.mock.calls.length).toBe(1); // the window still holds the refresh back
    expect((global as any).window.location.href).toContain("/login");
    jest.spyOn(Date, "now").mockRestore();
  });
});

// A page load is not only protected requests. Public ones succeed while the session is dead, and an
// unguarded clear of the quiet window let each of those successes re-arm it, so the next protected
// 401 asked again: one 2xx among seven 401s bought two POSTs, three bought four. The clear is gated
// on the replay mark now, because a replay of a retried request is the one answer that proves the
// refreshed session works.
describe("a public success during a dead session", () => {
  it("does not re-arm the window, so the next 401 still does not ask", async () => {
    const realNow = Date.now;
    let clock = realNow();
    jest.spyOn(Date, "now").mockImplementation(() => clock);
    // An hour past the clock an earlier case in this file left behind: this file shares one module
    // instance on purpose, and this case is about the window this case opens, not that one. It is
    // set rather than advanced because the earlier case's clock ran ahead of real time.
    clock = realNow() + 3_600_000;

    const postSpy = jest.spyOn(axios, "post").mockResolvedValue({ status: 201, data: {} } as any);
    sellerInstance.defaults.adapter = async (config: any) => {
      if (String(config?.url ?? "").includes("/public/health")) {
        return { status: 200, statusText: "OK", data: { ok: true }, headers: {}, config } as any;
      }
      throw unauthorized(config);
    };

    // Six protected requests: the first refreshes, the rest park behind it and replay into 401s.
    const refusals = [1, 2, 3, 4, 5, 6].map((n) => track(sellerInstance.direct.get(`/orders/api/seller/orders?page=${n}`)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(postSpy.mock.calls.length).toBe(1);
    expect(refusals.every((r) => r.status === 401)).toBe(true);

    // The page's own public request succeeds, inside the window and after the refresh finished.
    const publicOk = track(sellerInstance.direct.get("/public/health"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(publicOk.outcome).toBe("resolved");

    // One more protected request, still inside the five seconds. It must fail as the 401 it is
    // rather than ask for a second refresh. Clear the window on any 2xx and this is 2.
    const late = track(sellerInstance.direct.get("/dashboard/api/seller/analytics"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(postSpy.mock.calls.length).toBe(1);
    expect(late.status).toBe(401);

    jest.spyOn(Date, "now").mockRestore();
  });
});
