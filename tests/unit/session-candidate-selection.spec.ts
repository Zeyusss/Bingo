// A browser can carry more than one access token: an admin cookie, a user
// cookie, a seller cookie and a bearer, and they can be of different ages. The
// identity the request runs as is the first one that is genuinely live, not the
// first one whose signature checks out, and a dead identity must not shadow a
// live one or record its own version over it.
import jwt from "jsonwebtoken";
const findUser = jest.fn();
const findSeller = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: (...a: any[]) => findUser(...a) },
    sellers: { findUnique: (...a: any[]) => findSeller(...a) },
  },
}));
import isAuthenticated from "../../packages/middleware/isAuthenticated";
import { sessionIsStale } from "../../packages/middleware/isAuthenticatedFresh";

process.env.ACCESS_TOKEN_SECRET = "test-secret";

const sign = (id: string, role: string, tv?: number) =>
  jwt.sign(tv === undefined ? { id, role } : { id, role, tv }, "test-secret", {
    expiresIn: "15m",
  });

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  role: "user",
  tokenVersion: 5,
  isBlocked: false,
  isDeleted: false,
  deletedAt: null,
  avatar: null,
  ...over,
});

const run = async (cookies: Record<string, string>, bearer?: string) => {
  const req: any = {
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    cookies,
  };
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  const next = jest.fn();
  await isAuthenticated(req, res, next);
  return { req, res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  findUser.mockImplementation(async ({ where }: any) => account(where.id));
  findSeller.mockResolvedValue(null);
});

describe("which token becomes the request's identity", () => {
  it("takes the fresh user cookie when a stale admin cookie for the same account sits in front of it", async () => {
    const { req, res, next } = await run({
      admin_access_token: sign("u1", "admin", 4), // stale
      access_token: sign("u1", "user", 5), // fresh
    });
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.role).toBe("user");
    expect(req.user.id).toBe("u1");
    expect(sessionIsStale(req)).toBe(false);
  });

  it("takes the fresh user cookie when the stale admin cookie belongs to another account", async () => {
    findUser.mockImplementation(async ({ where }: any) =>
      where.id === "a1"
        ? account("a1", { role: "admin", tokenVersion: 7 })
        : account("u1"),
    );
    const { req, next } = await run({
      admin_access_token: sign("a1", "admin", 6), // stale
      access_token: sign("u1", "user", 5), // fresh
    });
    expect(next).toHaveBeenCalled();
    expect(req.role).toBe("user");
    expect(req.user.id).toBe("u1");
    expect(req.admin).toBeUndefined();
  });

  it("takes the fresh bearer when a stale cookie sits in front of it", async () => {
    const { req, next } = await run(
      { access_token: sign("u1", "user", 4) },
      sign("u1", "user", 5),
    );
    expect(next).toHaveBeenCalled();
    expect(req.role).toBe("user");
    expect(req.user.id).toBe("u1");
  });

  it("skips a blocked identity and uses the next live one", async () => {
    findUser.mockImplementation(async ({ where }: any) =>
      where.id === "a1" ? account("a1", { role: "admin", isBlocked: true }) : account("u1"),
    );
    const { req, next } = await run({
      admin_access_token: sign("a1", "admin", 5),
      access_token: sign("u1", "user", 5),
    });
    expect(next).toHaveBeenCalled();
    expect(req.user.id).toBe("u1");
  });

  it("refuses when every token is stale", async () => {
    const { res, next } = await run({
      admin_access_token: sign("u1", "admin", 4),
      access_token: sign("u1", "user", 4),
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].code).toBe("SESSION_STALE");
  });

  it("refuses a single stale token with the same 401", async () => {
    const { res, next } = await run({ access_token: sign("u1", "user", 4) });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].code).toBe("SESSION_STALE");
  });
});

describe("a failed lookup, and which reason the client hears", () => {
  it("does not refuse a live session because another candidate's lookup threw", async () => {
    findUser.mockImplementation(async ({ where }: any) => {
      if (where.id === "a1") throw new Error("connection reset");
      return account(where.id);
    });

    const { req, next } = await run({
      admin_access_token: sign("a1", "admin", 5),
      access_token: sign("u1", "user", 5),
    });

    expect(next).toHaveBeenCalled();
    expect(req.user.id).toBe("u1");
  });

  it("answers SESSION_STALE when that is one of the reasons", async () => {
    // The admin cookie names an account that no longer exists and the user cookie
    // is stale. Only the second answer tells the client to refresh.
    findUser.mockImplementation(async ({ where }: any) =>
      where.id === "gone" ? null : account(where.id, { tokenVersion: 9 }),
    );

    const { res, next } = await run({
      admin_access_token: sign("gone", "admin", 5),
      access_token: sign("u1", "user", 4),
    });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].code).toBe("SESSION_STALE");
  });
});

describe("what a live secondary identity records", () => {
  it("does not let a stale secondary overwrite the primary's version", async () => {
    findUser.mockImplementation(async ({ where }: any) =>
      account(where.id, { role: "admin" }),
    );
    const { req, next } = await run({
      admin_access_token: sign("u1", "admin", 5), // fresh primary
      access_token: sign("u1", "user", 4), // stale secondary
    });
    expect(next).toHaveBeenCalled();
    expect(req.tokenVersions).toEqual({ u1: 5 });
    expect(req.admin).toBeUndefined();
    // The point of the whole check: a fresh primary is not refused on the
    // sensitive routes because of a dead second cookie.
    expect(sessionIsStale(req)).toBe(false);
  });

  it("attaches a live secondary role and records its version", async () => {
    // The admin app sends its token as a bearer while the browser still carries
    // the user cookie, so the user is primary and the admin loads alongside it.
    findUser.mockImplementation(async ({ where }: any) =>
      where.id === "a1"
        ? account("a1", { role: "admin" })
        : account("u1", { role: "user" }),
    );
    const { req, next } = await run(
      { access_token: sign("u1", "user", 5) },
      sign("a1", "admin", 5),
    );
    expect(next).toHaveBeenCalled();
    expect(req.user.id).toBe("u1");
    expect(req.admin?.id).toBe("a1");
    expect(req.tokenVersions).toEqual({ u1: 5, a1: 5 });
    expect(sessionIsStale(req)).toBe(false);
  });
});

describe("the answers a single token already got", () => {
  it("still says missing when there is no token at all", async () => {
    const { res } = await run({});
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].message).toBe("Unauthorized ! Token Missing.");
  });

  it("still says invalid for a token that does not verify", async () => {
    const { res } = await run({ access_token: "not-a-jwt" });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].message).toBe("Unauthorized ! Token Invalid.");
  });

  // Row 299: recommendation-service now scopes cookieParser to the route that
  // reads a session instead of mounting it on the whole app. That makes the
  // parser something each route must remember, so a route that mounts this guard
  // and forgets it has req.cookies === undefined. Reading it directly threw a
  // TypeError inside the try, and the catch at the bottom of this function
  // answers every throw with 401 "Token Invalid." - a forgotten parser would
  // have presented as a dead session on every request, silently.
  it("reads a route that mounted no cookie parser as no session, not as a bad token", async () => {
    const req: any = { headers: {} };
    const res: any = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    await isAuthenticated(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].message).toBe("Unauthorized ! Token Missing.");
  });

  it("still refuses a demoted admin with 403", async () => {
    findUser.mockImplementation(async ({ where }: any) =>
      account(where.id, { role: "user" }),
    );
    const { res, next } = await run({ admin_access_token: sign("a1", "admin", 5) });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("still refuses an account that no longer exists", async () => {
    findUser.mockResolvedValue(null);
    const { res } = await run({ access_token: sign("u1", "user", 5) });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0].message).toBe("Forbidden ! User/Seller not found.");
  });

  it("still refuses a blocked account with 403 and a deleted one with 401", async () => {
    findUser.mockResolvedValueOnce(account("u1", { isBlocked: true }));
    expect((await run({ access_token: sign("u1", "user", 5) })).res.status).toHaveBeenCalledWith(403);
    findUser.mockResolvedValueOnce(account("u1", { isDeleted: true }));
    expect((await run({ access_token: sign("u1", "user", 5) })).res.status).toHaveBeenCalledWith(401);
  });
});
