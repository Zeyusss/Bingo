import { mountHealthRoutes } from "../../packages/middleware/health";

type Handler = (req: any, res: any) => unknown;

const mount = (deps: any) => {
  const routes: Record<string, Handler> = {};
  mountHealthRoutes({ get: (path, handler) => { routes[path] = handler as Handler; } }, "svc", deps);
  return routes;
};

const call = async (handler: Handler) => {
  let status = 0;
  let body: any;
  const res: any = { status: (s: number) => { status = s; return res; }, json: (b: any) => { body = b; } };
  await handler({}, res);
  return { status, body };
};

describe("/ready", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it("is 200 when the clients passed in answer", async () => {
    const routes = mount({
      database: { $runCommandRaw: jest.fn().mockResolvedValue({ ok: 1 }) },
      redis: { ping: jest.fn().mockResolvedValue("PONG") },
    });
    const { status, body } = await call(routes["/ready"]);
    expect(status).toBe(200);
    expect(body.checks).toEqual({ database: "ok", redis: "ok" });
  });

  it("is 503 and names the dependency that fails, and logs why", async () => {
    const routes = mount({
      database: { $runCommandRaw: jest.fn().mockRejectedValue(new Error("boom")) },
      redis: { ping: jest.fn().mockResolvedValue("PONG") },
    });
    const { status, body } = await call(routes["/ready"]);
    expect(status).toBe(503);
    expect(body.checks).toEqual({ database: "down", redis: "ok" });
    expect(console.error).toHaveBeenCalled();
  });

  it("a client that never answers is down within about 2 seconds", async () => {
    jest.useFakeTimers();
    const routes = mount({ redis: { ping: () => new Promise(() => {}) } });
    const pending = call(routes["/ready"]);
    await jest.advanceTimersByTimeAsync(2100);
    const { status, body } = await pending;
    jest.useRealTimers();
    expect(status).toBe(503);
    expect(body.checks.redis).toBe("down");
  });

  it("only checks what the service passes", async () => {
    const { status, body } = await call(mount({} as any)["/ready"]);
    expect(status).toBe(200);
    expect(body.checks).toEqual({});
  });
});

// The regression this guards: the probe used to look its clients up by a
// computed module name, which a webpack build cannot resolve, so every built
// service answered 503. The module must not contain a dynamic import.
describe("health.ts source", () => {
  it("has no computed import()", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../../packages/middleware/health.ts"), "utf8");
    expect(src).not.toMatch(/import\(\s*[a-zA-Z_]/);
    expect(src).not.toMatch(/require\(\s*[a-zA-Z_]/);
  });
});

describe("/health", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  // A number only the process can answer, such as how many job records it
  // failed to write since it booted (row 402/463). It rides on /health so the
  // admin page can read it from the service that owns it.
  it("carries the details the service passes", async () => {
    const routes = mount({ details: () => ({ jobRecordHealth: { writeFailures: 2, lastWriteFailure: null } }) });
    const { status, body } = await call(routes["/health"]);
    expect(status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.service).toBe("svc");
    expect(body.jobRecordHealth).toEqual({ writeFailures: 2, lastWriteFailure: null });
  });

  it("stays 200 when the details function throws, and logs it", async () => {
    const routes = mount({
      details: () => {
        throw new Error("counter exploded");
      },
    });
    const { status, body } = await call(routes["/health"]);
    expect(status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.jobRecordHealth).toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it("answers without details when the service passes none", async () => {
    const { status, body } = await call(mount({})["/health"]);
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(["service", "status", "uptimeSeconds"]);
  });

  // Shared middleware: a caller passing a key named status must not be able to
  // turn a 200 into a body that says the service is down.
  it("lets the liveness answer win over a details key with the same name", async () => {
    const routes = mount({
      details: () => ({ status: "down", service: "not-svc", uptimeSeconds: 999, extra: 1 }),
    });
    const { status, body } = await call(routes["/health"]);
    expect(status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.service).toBe("svc");
    expect(typeof body.uptimeSeconds).toBe("number");
    expect(body.uptimeSeconds).not.toBe(999);
    expect(body.extra).toBe(1);
  });
});
