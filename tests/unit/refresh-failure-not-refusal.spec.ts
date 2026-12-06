// Row 285. All three clients signed the person out on ANY failure of the refresh
// call, so a 500 or a timeout was treated exactly like the server saying "this
// session is over". Only a 400 or 401 from the refresh is a refusal.
//
// Each client's real response interceptor is driven with a 401 on the original
// request and a refresh that answers as the test says.
const mockToast = { error: jest.fn(), loading: jest.fn() };
jest.mock("react-hot-toast", () => ({ toast: mockToast }));
// The two consoles take their toast function from the app shell.
const toasts: string[] = [];
import {
  clearSessionRecoveryNotice,
  sessionRecoveryNotice,
} from "../../apps/seller-ui/src/utils/session-recovery";
const redirect = jest.fn();
jest.mock("../../apps/user-ui/src/utils/redirect", () => ({ runRedirectToLogin: () => redirect() }));
const clearSessionData = jest.fn();
jest.mock("../../apps/user-ui/src/store", () => ({
  useStore: { getState: () => ({ clearSessionData }) },
}));

import axios from "axios";
import { refreshRecoveryMessage, refreshWasRefused } from "../../packages/utils/http/refresh-outcome";
import userClient from "../../apps/user-ui/src/utils/axiosInstance";
import sellerClient, { setToastFunction as setSellerToast } from "../../apps/seller-ui/src/utils/axiosInstance";
import adminClient, { setLoggingOut, setToastFunction as setAdminToast } from "../../apps/admin-ui/src/utils/axiosInstance";

const originalError = () => {
  const error: any = new Error("401");
  error.config = { url: "/x", method: "get", headers: {}, metadata: {} };
  error.response = { status: 401, data: { message: "Unauthorized" }, headers: {} };
  return error;
};
const refreshAnswer = (status?: number) => {
  const error: any = new Error(status ? `refresh ${status}` : "timeout");
  if (status) error.response = { status, data: {} };
  return error;
};
// The shape the CSRF guard actually answers with, which is what the client's
// withCsrfRetry keys on (row 297).
const csrfAnswer = () => {
  const error: any = new Error("refresh 403 csrf");
  error.response = { status: 403, data: { code: "CSRF_TOKEN_MISSING" } };
  return error;
};
const rejected = (client: any) => client.interceptors.response.handlers[0].rejected;

const clients: Array<[string, any, string, string]> = [
  ["seller-ui", sellerClient, "/dashboard", "/login"],
  ["admin-ui", adminClient, "/dashboard", "/"],
];

beforeEach(() => {
  jest.restoreAllMocks();
  redirect.mockClear();
  clearSessionData.mockClear();
  mockToast.error.mockClear();
  toasts.length = 0;
  clearSessionRecoveryNotice();
  setSellerToast((message: string) => toasts.push(message));
  setAdminToast((message: string) => toasts.push(message));
});

describe("refreshWasRefused", () => {
  it.each([[400, true], [401, true], [403, false], [500, false], [502, false], [503, false], [429, false], [undefined, false]])(
    "status %s -> %s", (status, want) => {
      expect(refreshWasRefused(refreshAnswer(status as any))).toBe(want);
    });
  it("treats a non-error as not a refusal", () => {
    expect(refreshWasRefused(null)).toBe(false);
    expect(refreshWasRefused(undefined)).toBe(false);
  });
});

describe("refreshRecoveryMessage", () => {
  it("names the CSRF refusal and the action that helps", () => {
    const message = refreshRecoveryMessage(refreshAnswer(403));
    expect(message).toBeTruthy();
    expect(message).toContain("Reload");
  });
  it.each([[400], [401], [500], [503], [undefined]])(
    "says nothing for %s, which is either a refusal or an unremarkable failure",
    (status) => {
      expect(refreshRecoveryMessage(refreshAnswer(status as any))).toBeNull();
    },
  );
});

describe("user-ui", () => {
  beforeEach(() => {
    (global as any).window = { location: { pathname: "/profile" } };
  });
  it.each([[429], [500], [502], [undefined]])("keeps the session when the refresh answers %s", async (status) => {
    jest.spyOn(axios, "post").mockRejectedValue(refreshAnswer(status as any));
    await expect(rejected(userClient)(originalError())).rejects.toBeDefined();
    expect(clearSessionData).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("keeps the session and says what to do when the refresh answers 403", async () => {
    // 403 is the CSRF guard refusing the call, not the session ending: the
    // refresh cookie is valid and the person is genuinely signed in. Signing them
    // out would be wrong, and silence would be a dead end - every request 401s and
    // every refresh 403s with nothing on screen - so the client names the one
    // action that helps.
    jest.spyOn(axios, "post").mockRejectedValue(refreshAnswer(403));
    await expect(rejected(userClient)(originalError())).rejects.toBeDefined();
    expect(clearSessionData).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      expect.stringContaining("Reload"),
      expect.anything(),
    );
  });
  it.each([[400], [401]])("signs out when the refresh answers %s", async (status) => {
    jest.spyOn(axios, "post").mockRejectedValue(refreshAnswer(status));
    await expect(rejected(userClient)(originalError())).rejects.toBeDefined();
    expect(clearSessionData).toHaveBeenCalled();
    expect(redirect).toHaveBeenCalled();
  });

  it("retries a CSRF refusal once and keeps the session", async () => {
    // Same wrapper as the consoles (row 297): a 403 carrying the CSRF code is sent
    // a second time, and when that also fails the session stays and the buyer is
    // told to reload.
    const post = jest.spyOn(axios, "post").mockRejectedValue(csrfAnswer());
    await expect(rejected(userClient)(originalError())).rejects.toBeDefined();
    expect(post).toHaveBeenCalledTimes(2);
    expect(clearSessionData).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith(
      expect.stringContaining("Reload"),
      expect.anything(),
    );
  });
});

describe.each(clients)("%s", (_name, client, here, loginPath) => {
  let location: { pathname: string; href: string };
  beforeEach(() => {
    location = { pathname: here, href: here };
    (global as any).window = { location };
    // admin-ui latches a module-level isLoggingOut on the first sign-out and
    // never clears it, which is right in a browser (the page navigates away) and
    // wrong for a second test in the same file.
    setLoggingOut(false);
  });
  it.each([[429], [500], [503], [undefined]])("keeps the session when the refresh answers %s", async (status) => {
    jest.spyOn(axios, "post").mockRejectedValue(refreshAnswer(status as any));
    await expect(rejected(client)(originalError())).rejects.toBeDefined();
    expect(location.href).toBe(here);
  });

  it("retries a CSRF refusal once, then says reload once", async () => {
    // Row 297 wraps the refresh in withCsrfRetry, so a 403 carrying the CSRF code
    // is sent a second time with whatever token the server just set; when that
    // also fails the wrapper rethrows and the refusal reaches the branch that keeps
    // the session. Then two more requests fail the same way: the sentence is said
    // once, not once per request, because the consoles' toast takes no id to
    // dedupe on and the condition persists.
    const post = jest.spyOn(axios, "post").mockRejectedValue(csrfAnswer());
    for (let i = 0; i < 3; i += 1) {
      await expect(rejected(client)(originalError())).rejects.toBeDefined();
    }
    expect(post).toHaveBeenCalledTimes(6);
    expect(location.href).toBe(here);
    if (_name === "seller-ui") {
      // Row 308: the seller's sentence is a state, not a toast - the condition
      // lasts until the document reloads, so it is raised into the notice the
      // dashboard banner subscribes to and stays there.
      expect(sessionRecoveryNotice()).toContain("Reload");
      expect(toasts.filter((message) => message.includes("Reload"))).toHaveLength(0);
    } else {
      expect(toasts.filter((message) => message.includes("Reload"))).toHaveLength(1);
    }
  });

  it.each([[400], [401]])("signs out when the refresh answers %s", async (status) => {
    jest.spyOn(axios, "post").mockRejectedValue(refreshAnswer(status));
    await expect(rejected(client)(originalError())).rejects.toBeDefined();
    expect(location.href).toBe(loginPath);
  });

});
