// The exit code is the contract, and "clean" has to mean every step finished.
// A teardown that hit its bound never ran - on kafka-service that is
// consumer.disconnect(), which is the step that lets a batch commit - and it
// used to be reported as "shutdown complete ... (exit 0)".
jest.mock("@packages/libs/logs/send-logs", () => ({
  __esModule: true,
  flushLogs: jest.fn(async () => {}),
}));

jest.setTimeout(15000);

type Handler = () => void;

const install = (options: Record<string, unknown>) => {
  const handlers: Record<string, Handler> = {};
  jest.spyOn(process, "on").mockImplementation(((event: string, handler: Handler) => {
    handlers[event] = handler;
    return process;
  }) as never);
  const exit = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  // Fresh module per test: installGracefulShutdown refuses a second install in
  // one process, which is the behaviour its own case covers.
  jest.isolateModules(() => {
    const { installGracefulShutdown } = require("../../packages/libs/lifecycle");
    installGracefulShutdown(options);
  });
  return { handlers, exit };
};

const waitForExit = async (exit: jest.SpyInstance): Promise<number> => {
  for (let i = 0; i < 140; i++) {
    if (exit.mock.calls.length > 0) return exit.mock.calls[0][0] as number;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the shutdown never reached process.exit");
};

beforeEach(() => {
  jest.resetModules();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("exits 0 when the drain, the teardown and the flush all finished", async () => {
  const { handlers, exit } = install({
    service: "test-service",
    drainMs: 0,
    onDrained: async () => {},
  });

  handlers.SIGTERM();

  expect(await waitForExit(exit)).toBe(0);
});

it("exits 1 and says why when the teardown hits its bound", async () => {
  // This is the kafka-service shape: onDrained never settles, so
  // consumer.disconnect() never ran and the batch was never committed.
  const { handlers, exit } = install({
    service: "test-service",
    drainMs: 0,
    onDrained: () => new Promise<void>(() => {}),
  });

  handlers.SIGTERM();

  expect(await waitForExit(exit)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("extra teardown did not finish"),
  );
});
