/**
 * @jest-environment jsdom
 */
// Row 303: the admin console kept "a logout is in progress" in a module-level
// boolean and never cleared it. The interceptor calls handleLogout when a
// refresh is refused, and handleLogout only navigates when the current path is
// not "/". On the login page the path IS "/", so the flag was set and nothing
// navigated: the document never reloaded, module state survived, and every 401
// after the next sign-in was rejected at the top of the interceptor without a
// refresh ever being attempted. The admin signs back in, works for a while, and
// then the session stops refreshing with nothing on screen to say why.
//
// This drives the real interceptor, with the real refresh-outcome
// classification, through a refused refresh on "/" and then a second 401. At
// master the second 401 makes no refresh call at all, which is the defect.
import axios from "axios";
import adminClient from "../../apps/admin-ui/src/utils/axiosInstance";

const answerEveryRequestWith401 = () => {
  (adminClient.direct.defaults as any).adapter = async (config: any) => {
    const error: any = new Error("Request failed with status code 401");
    error.config = config;
    error.response = { status: 401, data: {}, headers: {} };
    throw error;
  };
};

describe("a refresh refused while the admin is on the login page", () => {
  let post: jest.SpyInstance;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    answerEveryRequestWith401();
    post = jest.spyOn(axios, "post");
  });

  afterEach(() => {
    post.mockRestore();
    delete (adminClient.direct.defaults as any).adapter;
  });

  it("leaves nothing latched, so the session that replaces it can still refresh", async () => {
    // The refresh is refused too: this is the sign-out the interceptor sees.
    post.mockRejectedValueOnce({ response: { status: 401 } });
    await expect(adminClient.direct.get("/api/logged-in-admin")).rejects.toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    // It stayed put, because the page is already "/".
    expect(window.location.pathname).toBe("/");

    // The admin signs in again and a token expires later: the next 401 has to
    // try a refresh. At master it is rejected before the refresh is reached.
    post.mockClear();
    post.mockResolvedValueOnce({ status: 201 });
    await expect(adminClient.direct.get("/api/logged-in-admin")).rejects.toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("still latches and leaves the page when the refusal happens anywhere else", async () => {
    // The control: the latch has a job. Off the login page a refused refresh is
    // a sign-out, the console navigates to "/", and the navigation reloads the
    // document, which is what resets the module state.
    window.history.replaceState({}, "", "/dashboard");
    post.mockRejectedValueOnce({ response: { status: 401 } });
    await expect(adminClient.direct.get("/api/logged-in-admin")).rejects.toBeTruthy();

    post.mockClear();
    post.mockResolvedValueOnce({ status: 201 });
    await expect(adminClient.direct.get("/api/logged-in-admin")).rejects.toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });
});
