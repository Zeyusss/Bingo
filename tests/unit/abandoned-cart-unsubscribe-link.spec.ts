process.env.EMAIL_UNSUBSCRIBE_SECRET = "unsubscribe-test-secret";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    abandoned_carts: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
      updateMany: jest.fn(),
    },
    cart_items: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
  },
}));

jest.mock("../../apps/product-service/src/services/abandoned-cart.service", () => ({
  __esModule: true,
  optOutOfCartEmails: jest.fn(async () => undefined),
  // The GET reads the opt-out state before it renders (row 1691, second half). These
  // cases are about the ask, so the buyer here has not opted out.
  hasOptedOut: jest.fn(async () => false),
}));

import crypto from "crypto";
import { optOutOfCartEmails } from "../../apps/product-service/src/services/abandoned-cart.service";
import {
  confirmUnsubscribeByLinkController,
  unsubscribeByLinkController,
} from "../../apps/product-service/src/controllers/abandoned-cart";
import { unsubscribeTokenFor } from "@packages/utils/unsubscribe-token";

const USER = "5f1d7c9a2b3e4f5a6b7c8d9e";

const makeRes = () => {
  const res: any = { statusCode: 200, headers: {} as Record<string, string>, body: "" };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.type = () => res;
  res.set = (key: string, value: string) => {
    res.headers[key] = value;
    return res;
  };
  res.send = (body: string) => {
    res.body = body;
    return res;
  };
  return res;
};

const makeReq = (query: Record<string, unknown> = {}, body: Record<string, unknown> = {}) => ({
  query,
  body,
});

const optOut = optOutOfCartEmails as unknown as jest.Mock;

const legacyToken = (userId: string) =>
  crypto.createHmac("sha256", process.env.EMAIL_UNSUBSCRIBE_SECRET as string)
    .update(`cart-emails:${userId}`)
    .digest("hex");

describe("unsubscribe link: the GET asks and the POST writes (row 1691)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL;
  });

  it("renders a confirm form on the GET and writes nothing", async () => {
    const res = makeRes();
    await unsubscribeByLinkController(
      makeReq({ userId: USER, token: unsubscribeTokenFor(USER) }),
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('method="post"');
    expect(res.body).toContain('name="userId"');
    expect(res.body).toContain('name="token"');
    expect(res.body).toContain("Nothing has changed yet");
    expect(optOut).not.toHaveBeenCalled();
  });

  it("keeps the token out of caches and indexes, and out of any cross-origin Referer", async () => {
    const res = makeRes();
    await unsubscribeByLinkController(
      makeReq({ userId: USER, token: unsubscribeTokenFor(USER) }),
      res,
    );
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.headers["X-Robots-Tag"]).toBe("noindex");
    // same-origin, not no-referrer: a no-referrer document submits this page's form
    // with Origin: null, which the origin guard refuses. Nothing on the page loads
    // from another origin, so no Referer is ever sent off-origin either way.
    expect(res.headers["Referrer-Policy"]).toBe("same-origin");
  });

  it("writes the opt-out on the POST", async () => {
    const res = makeRes();
    await confirmUnsubscribeByLinkController(
      makeReq({}, { userId: USER, token: unsubscribeTokenFor(USER) }),
      res,
    );
    expect(optOut).toHaveBeenCalledTimes(1);
    expect(optOut).toHaveBeenCalledWith(USER);
    expect(res.body).toContain("You are unsubscribed from cart reminder emails");
  });

  it("still writes when the fields arrive in the query of a POST", async () => {
    const res = makeRes();
    await confirmUnsubscribeByLinkController(
      makeReq({ userId: USER, token: unsubscribeTokenFor(USER) }),
      res,
    );
    expect(optOut).toHaveBeenCalledWith(USER);
  });

  it("writes nothing on either verb when the token is wrong", async () => {
    const get = makeRes();
    await unsubscribeByLinkController(makeReq({ userId: USER, token: "v1.1700000000.deadbeef" }), get);
    expect(get.body).toContain("This unsubscribe link is invalid or has expired");
    expect(optOut).not.toHaveBeenCalled();

    const post = makeRes();
    await confirmUnsubscribeByLinkController(
      makeReq({}, { userId: USER, token: "v1.1700000000.deadbeef" }),
      post,
    );
    expect(post.body).toContain("This unsubscribe link is invalid or has expired");
    expect(optOut).not.toHaveBeenCalled();
  });

  it("writes nothing when the user id is not one", async () => {
    const res = makeRes();
    await unsubscribeByLinkController(makeReq({ userId: "../../etc/passwd", token: "x" }), res);
    expect(res.body).toContain("invalid or has expired");
    expect(optOut).not.toHaveBeenCalled();
  });

  it("keeps a legacy link valid through the cutover, and still does not write on its GET", async () => {
    process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL = "2027-01-15T00:00:00Z";
    const get = makeRes();
    await unsubscribeByLinkController(makeReq({ userId: USER, token: legacyToken(USER) }), get);
    expect(get.body).toContain('method="post"');
    expect(optOut).not.toHaveBeenCalled();

    const post = makeRes();
    await confirmUnsubscribeByLinkController(
      makeReq({}, { userId: USER, token: legacyToken(USER) }),
      post,
    );
    expect(optOut).toHaveBeenCalledWith(USER);
  });

  it("stops accepting a legacy link after the cutover", async () => {
    process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL = "2020-01-01T00:00:00Z";
    const res = makeRes();
    await unsubscribeByLinkController(makeReq({ userId: USER, token: legacyToken(USER) }), res);
    expect(res.body).toContain("invalid or has expired");
    expect(optOut).not.toHaveBeenCalled();
  });
});
