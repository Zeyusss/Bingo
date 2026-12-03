// Object or array values in account fields are refused before they reach the database layer.
import { plainBodyFields } from "../../packages/middleware/plain-body-fields";

const run = (body: any) => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  plainBodyFields({ body } as any, res, next);
  return { res, next };
};

describe("plainBodyFields", () => {
  it("lets normal account bodies through", () => {
    const { next } = run({ email: "a@b.co", password: "Passw0rd1", name: "Ann", phone: "201012345678", otp: 123456 });
    expect(next).toHaveBeenCalled();
  });
  it("refuses an operator object in email or password", () => {
    expect(run({ email: { $ne: null }, password: "x" }).res.status).toHaveBeenCalledWith(400);
    expect(run({ email: "a@b.co", password: { $ne: "x" } }).res.status).toHaveBeenCalledWith(400);
  });
  it("refuses arrays and very long values", () => {
    expect(run({ otp: ["1"] }).res.status).toHaveBeenCalledWith(400);
    expect(run({ name: "x".repeat(500) }).res.status).toHaveBeenCalledWith(400);
  });
  it("ignores bodies that are not objects", () => {
    expect(run(undefined).next).toHaveBeenCalled();
  });
});
