import checkInternalToken from "@packages/middleware/check-internal-token";

const run = (req: any) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  checkInternalToken(req, res, next);
  return { res, next };
};

describe("checkInternalToken", () => {
  const old = process.env.INTERNAL_SERVICE_TOKEN;
  afterEach(() => {
    process.env.INTERNAL_SERVICE_TOKEN = old;
  });

  it("lets GET / through without a token", () => {
    const { next } = run({ method: "GET", path: "/", headers: {} });
    expect(next).toHaveBeenCalled();
  });

  it("lets GET /health and GET /ready through without a token, but not other methods", () => {
    expect(run({ method: "GET", path: "/health", headers: {} }).next).toHaveBeenCalled();
    expect(run({ method: "GET", path: "/ready", headers: {} }).next).toHaveBeenCalled();
    expect(run({ method: "POST", path: "/health", headers: {} }).res.status).toHaveBeenCalledWith(403);
  });

  it("accepts the right token", () => {
    process.env.INTERNAL_SERVICE_TOKEN = "secret";
    const { next } = run({ method: "GET", path: "/api/x", headers: { "x-internal-service-token": "secret" } });
    expect(next).toHaveBeenCalled();
  });

  it("rejects a wrong or missing token", () => {
    process.env.INTERNAL_SERVICE_TOKEN = "secret";
    expect(run({ method: "GET", path: "/api/x", headers: { "x-internal-service-token": "nope" } }).res.status).toHaveBeenCalledWith(403);
    expect(run({ method: "GET", path: "/api/x", headers: {} }).res.status).toHaveBeenCalledWith(403);
  });

  it("rejects everything when the server has no token configured", () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    const { res, next } = run({ method: "GET", path: "/api/x", headers: { "x-internal-service-token": "" } });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
