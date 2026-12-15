/**
 * @jest-environment node
 */
// #1788 made an unread hold figure refuse instead of pricing the balance at zero. The refusal was
// right and unreadable: `WalletFiguresUnreadable extends Error`, and `errorMiddleware` echoes a
// thrown error's own message only when it is an `AppError`. Everything else is answered as a 500
// carrying INTERNAL_SERVER_ERROR_MESSAGE, so the sentence the guard exists to produce - "heldMinor
// was not read, so the balance cannot be priced" (one of the three figures `figureRead` is called
// with; `pendingReleaseMinor` is computed from the rows and can never be the argument) - was
// replaced by "Internal Server Error" at the
// middleware, and the withdrawals page printed that in the slot meant to tell the seller why.
//
// So the case is the wire, not the class: throw the guard through the real middleware and read
// what a client would receive.
import express from "express";
import { once } from "events";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "@packages/error-handler/generic-messages";
import { WalletFiguresUnreadable, rowAmountMinor } from "@packages/utils/seller-ledger";

const app = express();
// The logging middleware sets this on every request in the real app; here it is one fixed value so
// the case can assert the log line carries the request's own id rather than a placeholder.
app.use((req: any, _res: any, next: any) => {
  req.requestId = "req-test-1";
  next();
});
app.get("/wallet", () => {
  throw new WalletFiguresUnreadable("heldMinor", "walletBalanceOf");
});
app.get("/row", () => {
  // The row reader, which is what a hold sum calls. Same guard, different reader: the log line's
  // second half is the part that has to fit it.
  rowAmountMinor("not-a-number", "heldMinorForShop");
});
app.get("/other-code", () => {
  // A real code this app throws, not a nonsense string: if the middleware ever grows a legitimate
  // table of codes, a fake one would keep passing while a real one would not.
  const error: any = new Error("csrf token missing, but this handler is not the guard");
  error.code = "CSRF_TOKEN_MISSING";
  throw error;
});
app.use(errorMiddleware);

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => {
  server?.close();
});

it("answers the guard's own sentence, not the generic 500 one", async () => {
  const res = await fetch(`${base}/wallet`);
  const body = await res.json();

  expect(res.status).toBe(409);
  // The sentence a seller reads, not the one a developer reads: the field name and the function
  // moved to the log (see the legibility case below).
  expect(body.message).toBe(
    "Part of your balance could not be read, so we cannot price a withdrawal. Trying again will " +
      "not clear it: a record behind this balance has to be repaired, so please contact support.",
  );
  // The half that matters for a person: the panel must not offer a retry that cannot work.
  expect(body.message).toContain("Trying again will not clear it");
  expect(body.message).not.toBe(INTERNAL_SERVER_ERROR_MESSAGE);
  expect(body.message).not.toMatch(/Internal Server Error/);
  expect(body.code).toBe("WALLET_FIGURES_UNREADABLE");
});

it("names the total a row's amount costs, not a balance that reader was never pricing", async () => {
  // The guard's log line ends with a consequence. For the three subtracted figures that is the
  // balance; a hold sum reads rows and prices a hold, so the balance sentence was accurate one step
  // removed and wrong as the reader's own account of what it was doing. The wire sentence is the
  // same for both, because a seller reads the same refusal either way.
  const logged = jest.spyOn(console, "error").mockImplementation(() => {});

  try {
    const res = await fetch(`${base}/row`);
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.message).toContain("Part of your balance could not be read");
    const line = logged.mock.calls.map((call) => String(call[0])).join("\n");
    expect(line).toContain(
      "heldMinorForShop: a row's amountMinor was not read, so the total that row belongs to cannot be priced",
    );
    // The clause that did not fit, gone rather than appended to.
    expect(line).not.toContain("so the balance cannot be priced");
  } finally {
    logged.mockRestore();
  }
});

it("is a 409 rather than a 5xx, because the request was well formed", async () => {
  const res = await fetch(`${base}/wallet`);

  // A 5xx would read as a server crash and invite a retry that cannot help; the missing figure is
  // a state the caller can be told about and the seller can act on by reloading.
  expect(res.status).toBeLessThan(500);
  expect(res.status).toBeGreaterThanOrEqual(400);
});

it("does not let any other coded error speak for itself", async () => {
  // The branch is keyed on one exact code. Widening it to "any error that carries a code" would
  // let every error in the app echo its own message to a client - a message-leak surface in a
  // generic middleware, one keystroke from the current state. This is the assertion that notices.
  const res = await fetch(`${base}/other-code`);
  const body = await res.json();

  expect(res.status).toBe(500);
  expect(body.message).toBe(INTERNAL_SERVER_ERROR_MESSAGE);
  // Not merely a 500: a 500 carrying the thrown sentence is the leak, so the message is asserted.
  expect(body.message).not.toContain("csrf token missing");
  expect(body.code).toBeUndefined();
});

it("carries no identifier shape on the wire", async () => {
  // The verifier forced this refusal and the panel printed, between three humane sentences,
  // "walletBalanceOf: pendingReleaseMinor was not read, so the balance cannot be priced". Presence
  // was the fix and it was present; legibility is a different property.
  //
  // What this measures, named as what it measures: the absence of camelCase, snake_case and
  // call-shaped text on the wire. It is not a test of whether a sentence reads well for a person -
  // "The pending release figure was not read, so the balance cannot be priced." passes every
  // assertion here and is still developer prose in plain words. Pinning the exact sentence is the
  // wire case above; this is the shape check beside it.
  const res = await fetch(`${base}/wallet`);
  const body = await res.json();

  expect(body.message).not.toMatch(/[a-z]+[A-Z][A-Za-z]*/); // walletBalanceOf, heldMinor, ...
  expect(body.message).not.toMatch(/[a-z]+_[a-z]+/); // pending_release_minor
  expect(body.message).not.toMatch(/\(\)/); // a call, not a sentence
  expect(body.message).toMatch(/[.!?]$/);
});

it("keeps the diagnostic in the log, which is where it belongs", async () => {
  // Trading a developer sentence for a seller sentence is only a fix if the developer sentence
  // survives somewhere. It is the log: the figure that was unread, the function, and the reason.
  const logged = jest.spyOn(console, "error").mockImplementation(() => {});

  try {
    await fetch(`${base}/wallet`);

    const line = logged.mock.calls.map((call) => String(call[0])).join("\n");
    expect(line).toContain("heldMinor");
    expect(line).toContain("walletBalanceOf");
    expect(line).toContain("was not read");
    // The code the panel received, so a search for it in the logs finds this line...
    expect(line).toContain("WALLET_FIGURES_UNREADABLE");
    // ...and the request id, which pairs it with the structured record the logging middleware
    // writes with the user and the stack. Two sellers at once otherwise produce two identical lines.
    expect(line).toContain("[req-test-1]");
    expect(line).not.toContain("no-request-id");
  } finally {
    logged.mockRestore();
  }
});
