// The route-guard checker proves a constructEvent call is present in the
// create-order handler. This is the test that shows the call is honored: when
// Stripe's verification throws, the handler answers 400 and writes nothing.
// Every other spec mocks constructEvent to succeed, so the rejection path was
// never exercised.
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

const redisMock = { get: jest.fn(), del: jest.fn(), set: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: redisMock }));

// Any model method that is called is recorded; a rejected delivery must call none.
const calls: string[] = [];
const model = (name: string) =>
  new Proxy({}, { get: (_t, method: string) => (...args: unknown[]) => (calls.push(`${name}.${method}`), Promise.resolve(null)) });
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_t, name: string) =>
        name === "$transaction" ? (work: any) => (calls.push("$transaction"), work({})) : model(name),
    },
  ),
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({ releaseReservation: jest.fn() }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { createOrder } from "../../apps/order-service/src/controllers/order";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

describe("create-order webhook signature", () => {
  beforeEach(() => {
    calls.length = 0;
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("answers 400 and writes nothing when constructEvent throws", async () => {
    constructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature for payload");
    });
    const res = makeRes();
    const next = jest.fn();

    await createOrder({ headers: { "stripe-signature": "forged" }, rawBody: "{}" } as any, res, next);

    expect(constructEvent).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith("Webhook Error: invalid signature");
    expect(calls).toEqual([]);
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("answers 400 before verifying when the signature header is missing", async () => {
    const res = makeRes();
    await createOrder({ headers: {}, rawBody: "{}" } as any, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(constructEvent).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});
