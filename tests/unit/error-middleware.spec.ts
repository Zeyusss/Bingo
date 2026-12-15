// Errors caused by the caller answer 4xx, anything else stays a 500.
import { errorMiddleware } from "../../packages/error-handler/error-middleware";
import { ValidationError } from "../../packages/error-handler";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "../../packages/error-handler/generic-messages";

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

describe("a row the client could not deserialize", () => {
  // Prisma's P2032: the stored value is not the type the schema declares. Measured on a real replica
  // set, this is the code an absent or null amount on a required money column throws - the corrupt-row
  // shape the wallet's own guards exist for - and it had no arm here, so it reached a seller as
  // "Internal Server Error" beside an invitation to try again.
  it("answers with the code and a sentence that says a retry cannot clear it", () => {
    const res = run({ code: "P2032", message: "Failed to deserialize column of type 'Int32'." });

    expect(res.status).toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0][0];
    // The code, not just the status: the panel keys on it.
    expect(body.code).toBe("RECORD_UNREADABLE");
    expect(body.message).toContain("trying again will not clear it");
    expect(body.message).toContain("please contact support");
    expect(body.message).not.toBe(INTERNAL_SERVER_ERROR_MESSAGE);
    expect(body.message).not.toMatch(/Internal Server Error/);
  });

  it("leaves the generic answer alone for an error that carries no code", () => {
    // The arm is conditional on one code. A widening would let every unexpected failure speak as a
    // data fault, which is the same class of mistake as echoing arbitrary messages.
    const res = run(new Error("boom"));

    expect(res.status).toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBeUndefined();
    expect(body.message).toBe(INTERNAL_SERVER_ERROR_MESSAGE);
  });

  it("leaves the neighbouring code's own answer alone", () => {
    // P2023 keeps its arm and its sentence; this cut adds one branch rather than re-pointing one.
    const res = run({ code: "P2023" });

    expect(res.status).toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe("RECORD_UNREADABLE");
    expect(body.message).toBe(
      "Something on our side could not be read, so this could not be completed. We cannot confirm what changed on your account, and trying again will not clear it: a record has to be repaired, so please contact support.",
    );
  });
});
