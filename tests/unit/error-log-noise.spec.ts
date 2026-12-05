// A refused checkout is not a crash.
//
// A coupon the buyer has already used came back as a 400 with its own sentence,
// and the shared error middleware logged it at ERROR as "Unhandled error: You
// have already used this coupon." Every expected refusal looked like a failure,
// which is how a real one gets missed.
jest.mock("../../packages/libs/logs/send-logs", () => ({ sendLog: jest.fn() }));

import { sendLog } from "../../packages/libs/logs/send-logs";
import { createErrorLoggingMiddleware } from "../../packages/middleware/logging.middleware";
import { ValidationError, NotFoundError } from "../../packages/error-handler";

const log = sendLog as unknown as jest.Mock;

const run = (error: any) => {
  const req: any = {
    method: "POST",
    originalUrl: "/order/api/create-payment-session",
    body: { coupon: { code: "SAVE10" } },
    query: {},
    params: {},
    requestId: "req-1",
    user: { id: "u1" },
  };
  const next = jest.fn();
  createErrorLoggingMiddleware("order-service")(error, req, {} as any, next);
  return { next, entry: log.mock.calls[log.mock.calls.length - 1]?.[0] };
};

beforeEach(() => {
  log.mockReset();
  log.mockResolvedValue(undefined);
});

describe("error logging", () => {
  it("logs an expected refusal as a warning, with its own line and no stack", () => {
    const { entry } = run(new ValidationError("You have already used this coupon."));

    expect(entry.type).toBe("warning");
    expect(entry.message).toBe("Refused 400: You have already used this coupon.");
    expect(entry.metadata.statusCode).toBe(400);
    expect(entry.metadata.stack).toBeUndefined();
    // The refusal still says what was asked for, so it can be traced.
    expect(entry.metadata.url).toBe("/order/api/create-payment-session");
  });

  it("keeps ERROR, the stack and the unhandled wording for a real failure", () => {
    const { entry } = run(new Error("mongo connection lost"));

    expect(entry.type).toBe("error");
    expect(entry.message).toBe("Unhandled error: mongo connection lost");
    expect(entry.metadata.statusCode).toBe(500);
    expect(entry.metadata.stack).toContain("mongo connection lost");
  });

  it("treats a 404 as a refusal and a 500 as a failure", () => {
    expect(run(new NotFoundError("Order not found")).entry.type).toBe("warning");

    const serverError: any = new Error("provider down");
    serverError.statusCode = 503;
    expect(run(serverError).entry.type).toBe("error");
  });

  it("still passes the error on to the next handler", () => {
    const error = new ValidationError("nope");
    const { next } = run(error);
    expect(next).toHaveBeenCalledWith(error);
  });
});
