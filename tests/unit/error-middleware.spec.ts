// Errors caused by the caller answer 4xx, anything else stays a 500.
import { errorMiddleware } from "../../packages/error-handler/error-middleware";
import { ValidationError } from "../../packages/error-handler";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "../../packages/error-handler/generic-messages";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";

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
  it("answers 409 for a row it could not read and 404 for a missing record", () => {
    // P2023 is "inconsistent column data": the row is broken, not the request. It used to answer 500,
    // which told every status-only reader - a monitor counting 5xx, a client retrying 5xx by default -
    // that a data repair was a server fault. 409 says what the sentence says: this conflicts with
    // being read and a retry cannot clear it. The id was valid; the stored value was not.
    expect(run({ code: "P2023" }).status).toHaveBeenCalledWith(409);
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

    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    // The code, not just the status: the panel keys on it.
    expect(body.code).toBe("RECORD_UNREADABLE");
    expect(body.message).toMatch(/retrying will not clear it/i);
    expect(body.message).toMatch(/contact support/i);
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

    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe("RECORD_UNREADABLE");
    expect(body.message).toBe(
      "Something on our side could not be read, so this request stopped and may have gone through. Retrying will not clear it. Contact support and say what you were doing.",
    );
  });

  it("does not go back to the two-voice rhythm this sentence was rewritten out of", () => {
    // The sentence a buyer, a seller and an operator all read when a stored row cannot be read.
    // It was rewritten because the old one read machine-made: "so this could not be completed"
    // followed by "We cannot confirm what changed on your account" is a system reporting its own
    // state in two voices, and every sentence was the same length. The pin above holds the words;
    // this holds the decision behind them, so a future edit cannot quietly restore the shape.
    expect(RECORD_UNREADABLE_MESSAGE).not.toMatch(/could not be completed/i);
    expect(RECORD_UNREADABLE_MESSAGE).not.toMatch(/We cannot confirm what changed/i);
    // And the part that must never go: the dead end. A seller who retries a broken row loses a day.
    expect(RECORD_UNREADABLE_MESSAGE).toMatch(/retrying will not clear it/i);
    // And it may not claim what did or did not happen to the request. The same sentence is sent for
    // a read and a write, and on the write arm the write can have committed before its returning
    // read threw, so a first clause that says the request did not go through is false there. The
    // first draft of this line did exactly that and the reviewer refused it. These three are the
    // shapes we have seen, not the shapes there are: the property has no shape to match, so a
    // reword to "was not applied" or "nothing was sent" passes this and only the whole-string pin
    // catches it. The list is a reminder for the author who rewrites, not a check on them.
    for (const claim of [/did not go through/i, /nothing (?:was|has) changed/i, /nothing happened/i]) {
      expect({ claim: String(claim), said: claim.test(RECORD_UNREADABLE_MESSAGE) }).toEqual({
        claim: String(claim),
        said: false,
      });
    }
    // Length is the property the three surfaces measured, so it is held as a number: the sentence
    // has to fit a 294px card at 390, and the version that did not was forty words. Thirty here, at
    // the ceiling, and a rewrite that grows it past thirty has to say why.
    //
    // The number is a proxy for that measurement, not the measurement. The sentence fits the card
    // because of how long these words are, not because thirty is where it breaks: thirty short
    // words and thirty long ones are different shapes, so a twenty-nine-word rewrite can still
    // overflow and this line passes it. Only the render sees the real defect, and it is the render a
    // rewrite of this sentence has to be checked against.
    expect(RECORD_UNREADABLE_MESSAGE.split(/\s+/).length).toBeLessThanOrEqual(30);
  });
});
