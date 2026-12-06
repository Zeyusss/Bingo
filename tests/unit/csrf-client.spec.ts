// Row 297, client half: the header the UIs send and the one retry they are allowed.
//
// The rules this pins down:
// - Only a state-changing request carries the header, and only when the browser
//   actually holds a token. A read never sends one.
// - A CSRF refusal is retried exactly once, with the token the server set on that
//   refusal. A second refusal surfaces - never a loop - and never a sign-out.
// - Anything that is not a CSRF refusal is not retried at all.
import {
  CSRF_COOKIE_BY_ROLE,
  CSRF_FAILURE_CODE,
  CSRF_HEADER,
  csrfFetch,
  csrfHeadersFor,
  isCsrfFailure,
  withCsrfRetry,
} from "../../packages/libs/auth/csrf-client";

const setCookie = (value: string | null) => {
  (global as any).document = value === null ? { cookie: "" } : { cookie: value };
};

const csrfRefusal = () => ({
  response: { status: 403, data: { status: "error", code: CSRF_FAILURE_CODE } },
});

afterEach(() => {
  delete (global as any).document;
});

describe("csrfHeadersFor", () => {
  it("sends the token on a write and nothing on a read", () => {
    setCookie(`${CSRF_COOKIE_BY_ROLE.user}=token-1; other=x`);
    expect(csrfHeadersFor("user", "post")).toEqual({ [CSRF_HEADER]: "token-1" });
    expect(csrfHeadersFor("user", "DELETE")).toEqual({ [CSRF_HEADER]: "token-1" });
    expect(csrfHeadersFor("user", "get")).toEqual({});
  });

  it("reads each role's own cookie", () => {
    setCookie(`${CSRF_COOKIE_BY_ROLE.seller}=seller-token; ${CSRF_COOKIE_BY_ROLE.user}=user-token`);
    expect(csrfHeadersFor("seller", "put")).toEqual({ [CSRF_HEADER]: "seller-token" });
    expect(csrfHeadersFor("user", "put")).toEqual({ [CSRF_HEADER]: "user-token" });
    // No admin session: it falls back to another app's token rather than sending
    // none, which is what the shared-browser refresh needs.
    expect(csrfHeadersFor("admin", "put")).toEqual({ [CSRF_HEADER]: "user-token" });
  });

  it("falls back to another app's token when this app has no session", () => {
    // A browser with a buyer signed in and no admin session: the admin app's
    // refresh is presented with the buyer's session, so it must carry the buyer's
    // token. The server still checks it against the sessions presented.
    setCookie(`${CSRF_COOKIE_BY_ROLE.user}=buyer-token`);
    expect(csrfHeadersFor("admin", "post")).toEqual({ [CSRF_HEADER]: "buyer-token" });
    // ... but its own session's token wins when it has one.
    setCookie(`${CSRF_COOKIE_BY_ROLE.user}=buyer-token; ${CSRF_COOKIE_BY_ROLE.admin}=admin-token`);
    expect(csrfHeadersFor("admin", "post")).toEqual({ [CSRF_HEADER]: "admin-token" });
  });

  it("sends nothing when the tab has no token yet", () => {
    setCookie(null);
    expect(csrfHeadersFor("user", "post")).toEqual({});
  });
});

describe("isCsrfFailure", () => {
  it("matches only a 403 with the CSRF code", () => {
    expect(isCsrfFailure(csrfRefusal())).toBe(true);
    expect(isCsrfFailure({ response: { status: 403, data: { code: "OTHER" } } })).toBe(false);
    expect(isCsrfFailure({ response: { status: 401, data: { code: CSRF_FAILURE_CODE } } })).toBe(false);
    expect(isCsrfFailure(new Error("network"))).toBe(false);
  });
});

describe("withCsrfRetry", () => {
  it("retries once with the token the refusal handed back, and succeeds", async () => {
    setCookie(null);
    const send = jest.fn(async (headers: Record<string, string>) => {
      if (!headers[CSRF_HEADER]) {
        // What the browser does with the 403's Set-Cookie before the retry.
        setCookie(`${CSRF_COOKIE_BY_ROLE.user}=fresh-token`);
        throw csrfRefusal();
      }
      return { ok: true };
    });

    await expect(withCsrfRetry(send, "user")).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toEqual({});
    expect(send.mock.calls[1][0]).toEqual({ [CSRF_HEADER]: "fresh-token" });
  });

  it("gives up after one retry instead of looping", async () => {
    setCookie(`${CSRF_COOKIE_BY_ROLE.user}=stale-token`);
    const send = jest.fn(async () => {
      throw csrfRefusal();
    });

    await expect(withCsrfRetry(send, "user")).rejects.toMatchObject(csrfRefusal());
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not retry anything that is not a CSRF refusal", async () => {
    setCookie(`${CSRF_COOKIE_BY_ROLE.user}=token-1`);
    const error = { response: { status: 500, data: {} } };
    const send = jest.fn(async () => {
      throw error;
    });

    await expect(withCsrfRetry(send, "user")).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("csrfFetch", () => {
  const response = (status: number, body: any) => ({
    status,
    clone() {
      return { json: async () => body };
    },
  });

  it("retries once when the first response is a CSRF refusal", async () => {
    setCookie(null);
    const fetchMock = jest
      .fn()
      .mockImplementationOnce(async () => {
        setCookie(`${CSRF_COOKIE_BY_ROLE.seller}=after-refusal`);
        return response(403, { code: CSRF_FAILURE_CODE });
      })
      .mockImplementationOnce(async () => response(200, { ok: true }));
    (global as any).fetch = fetchMock;

    const res = await csrfFetch("seller", "/api/refresh-token", { method: "POST" });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1][1] as any).headers[CSRF_HEADER]).toBe("after-refusal");

    delete (global as any).fetch;
  });

  it("returns the second refusal rather than trying again", async () => {
    setCookie(`${CSRF_COOKIE_BY_ROLE.seller}=stale`);
    const fetchMock = jest.fn(async () => response(403, { code: CSRF_FAILURE_CODE }));
    (global as any).fetch = fetchMock;

    const res = await csrfFetch("seller", "/api/refresh-token", { method: "POST" });
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    delete (global as any).fetch;
  });

  it("does not retry a 403 with another code", async () => {
    setCookie(`${CSRF_COOKIE_BY_ROLE.seller}=stale`);
    const fetchMock = jest.fn(async () => response(403, { code: "FORBIDDEN" }));
    (global as any).fetch = fetchMock;

    const res = await csrfFetch("seller", "/api/refresh-token", { method: "POST" });
    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    delete (global as any).fetch;
  });
});
