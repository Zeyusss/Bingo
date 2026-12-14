/**
 * @jest-environment node
 */
// #1788 made an unread hold figure refuse instead of pricing the balance at zero. The refusal was
// right and unreadable: `WalletFiguresUnreadable extends Error`, and `errorMiddleware` echoes a
// thrown error's own message only when it is an `AppError`. Everything else is answered as a 500
// carrying INTERNAL_SERVER_ERROR_MESSAGE, so the sentence the guard exists to produce - "heldMinor
// was not read, so the balance cannot be priced" - was replaced by "Internal Server Error" at the
// middleware, and the withdrawals page printed that in the slot meant to tell the seller why.
//
// So the case is the wire, not the class: throw the guard through the real middleware and read
// what a client would receive.
import express from "express";
import { once } from "events";
import { errorMiddleware } from "@packages/error-handler/error-middleware";
import { INTERNAL_SERVER_ERROR_MESSAGE } from "@packages/error-handler/generic-messages";
import { WalletFiguresUnreadable } from "@packages/utils/seller-ledger";

const app = express();
app.get("/wallet", () => {
  throw new WalletFiguresUnreadable("heldMinor");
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
  expect(body.message).toContain("heldMinor was not read");
  expect(body.message).toContain("cannot be priced");
  expect(body.message).not.toBe(INTERNAL_SERVER_ERROR_MESSAGE);
  expect(body.message).not.toMatch(/Internal Server Error/);
  expect(body.code).toBe("WALLET_FIGURES_UNREADABLE");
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
