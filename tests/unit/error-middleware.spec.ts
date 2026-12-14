// Errors caused by the caller answer 4xx, anything else stays a 500.
import { errorMiddleware } from "../../packages/error-handler/error-middleware";
import { ValidationError } from "../../packages/error-handler";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = (err: any) => {
  const res = makeRes();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  errorMiddleware(err, { method: "GET", url: "/x" } as any, res, jest.fn());
  return res;
};

describe("errorMiddleware", () => {
  it("keeps the status of an app error", () => {
    expect(run(new ValidationError("bad")).status).toHaveBeenCalledWith(400);
  });
  it("answers 400 for a body that is not valid JSON", () => {
    expect(run({ type: "entity.parse.failed" }).status).toHaveBeenCalledWith(400);
  });
  it("answers 413 for a body that is too large", () => {
    expect(run({ type: "entity.too.large" }).status).toHaveBeenCalledWith(413);
  });
  it("answers 500 for a row it could not read and 404 for a missing record", () => {
    // P2023 is "inconsistent column data": the row is broken, not the request, so it is a server
    // fault and not a 4xx. The id was valid; the stored value was not.
    expect(run({ code: "P2023" }).status).toHaveBeenCalledWith(500);
    expect(run({ code: "P2025" }).status).toHaveBeenCalledWith(404);
  });
  it("answers 500 for anything else", () => {
    expect(run(new Error("boom")).status).toHaveBeenCalledWith(500);
  });
});
