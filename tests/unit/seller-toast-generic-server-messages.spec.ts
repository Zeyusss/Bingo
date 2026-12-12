// The seller's toast prefers the sentence a route wrote for the seller. That is wrong for the
// error-handler package's own catch-alls: "Internal Server Error" is true and it is log-speak,
// and it replaced a line that told the seller to try again.
//
// The package owns those sentences, so the question "is this one of yours" is a predicate the
// package exports, and this file holds it to the package's real exports rather than a copy of
// the strings:
//   - the walk constructs every exported error class with no arguments, so a default added to a
//     5xx or 429 class later is caught here because the walk sees it;
//   - the middleware's own 500 body is produced by running it, and its source is scanned so the
//     message there must be an imported constant. Without that scan a bare literal added to the
//     middleware would be invisible to every check above, and the guarantee would hold for
//     class defaults only.
import { readFileSync } from "fs";
import { join } from "path";
import * as errorHandler from "../../packages/error-handler";
import { errorMiddleware } from "../../packages/error-handler/error-middleware";
import * as genericMessages from "../../packages/error-handler/generic-messages";

const { isGenericServerMessage } = genericMessages;

const RETRY_LINE = "The server had a problem with that request. Try again in a moment.";

describe("the package's generic messages", () => {
  const classes: Array<new () => any> = Object.values(errorHandler as Record<string, any>).filter(
    (value) => typeof value === "function" && value.prototype instanceof errorHandler.AppError,
  );

  it("walks a real set of classes", () => {
    expect(classes.length).toBeGreaterThan(8);
  });

  const read = (file: string) => readFileSync(join(__dirname, "../../packages/error-handler", file), "utf8");
  // The names the file imports from ./generic-messages, which is the only supplier allowed.
  const importedFrom = (source: string): Set<string> => {
    const match = /import\s*\{([^}]*)\}\s*from\s*["']\.\/generic-messages["']/.exec(source);
    return new Set((match?.[1] ?? "").split(",").map((name) => name.trim()).filter(Boolean));
  };
  const exported = genericMessages as Record<string, unknown>;

  it("calls the default of every 5xx class generic", () => {
    const reachable = classes.map((Cls) => new Cls()).filter((e) => e.statusCode >= 500);
    expect(reachable.length).toBeGreaterThanOrEqual(3);
    for (const error of reachable) {
      expect({ name: error.constructor.name, generic: isGenericServerMessage(error.message) }).toEqual({
        name: error.constructor.name,
        generic: true,
      });
    }
  });

  it("takes every 5xx class's default from a constant it imports, and the constant is the message", () => {
    const source = read("index.ts");
    const imported = importedFrom(source);
    for (const Cls of classes) {
      const error = new Cls();
      if (error.statusCode < 500) continue;
      const name = Cls.name;
      const block = source.slice(source.indexOf(`export class ${name} `)).split(/\nexport class /)[0];
      const supplier = /message\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/.exec(block)?.[1];
      expect(supplier).toBeDefined();
      expect({ name, imported: imported.has(supplier as string) }).toEqual({ name, imported: true });
      expect(exported[supplier as string]).toBe(error.message);
    }
  });

  it("calls the middleware's own 500 body generic", () => {
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    jest.spyOn(console, "log").mockImplementation(() => {});
    errorMiddleware(new Error("boom"), { method: "GET", url: "/x" } as any, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(500);
    expect(isGenericServerMessage(res.json.mock.calls[0][0].message)).toBe(true);
  });

  it("takes the middleware's 500 message from an imported constant whose value it sends", () => {
    const source = read("error-middleware.ts");
    const at = source.indexOf("res.status(500)");
    expect(at).toBeGreaterThan(-1);
    const supplier = /message:\s*([A-Za-z_][A-Za-z0-9_]*)\s*,?\s*\}/.exec(source.slice(at))?.[1];
    expect(supplier).toBeDefined();
    expect(importedFrom(source).has(supplier as string)).toBe(true);
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    jest.spyOn(console, "log").mockImplementation(() => {});
    errorMiddleware(new Error("boom"), { method: "GET", url: "/x" } as any, res, jest.fn());
    expect(exported[supplier as string]).toBe(res.json.mock.calls[0][0].message);
  });

  it("does not swallow a sentence that merely contains one of the words", () => {
    expect(isGenericServerMessage("Database error while saving your payout: the account is frozen.")).toBe(false);
    expect(isGenericServerMessage("internal server error")).toBe(false);
    expect(isGenericServerMessage(undefined)).toBe(false);
  });
});

// The 5xx toast has an eight-second window held in module state, so each case loads a fresh client.
const freshClient = () => {
  const toasts: Array<{ message: string; type: string }> = [];
  let rejected: any;
  jest.isolateModules(() => {
    const client = require("../../apps/seller-ui/src/utils/axiosInstance");
    client.setToastFunction(((message: string, type: string) => toasts.push({ message, type })) as any);
    rejected = (client.default as any).interceptors.response.handlers[0].rejected;
  });
  return { toasts, rejected };
};
// A read by default, because the retry line is advice about a read: the write cases below pass
// their own method and are the ones that must not be told to send it again.
const answer = (status: number, message: unknown, method = "get") => {
  const error: any = new Error(`${status}`);
  error.config = { url: "/order/seller/x", method, headers: {}, metadata: {} };
  error.response = { status, data: { message }, headers: {} };
  return error;
};

describe("the seller's 5xx toast", () => {
  const generics = ["Internal Server Error", "Internal server error", "Database error", "Service unavailable"];
  for (const message of generics) {
    it(`says the retry line, not "${message}"`, async () => {
      const { toasts, rejected } = freshClient();
      await expect(rejected(answer(500, message))).rejects.toBeTruthy();
      expect(toasts.map((t) => t.message)).toEqual([RETRY_LINE]);
    });
  }

  it("still shows a sentence a route wrote", async () => {
    const { toasts, rejected } = freshClient();
    const sentence = "That withdrawal is already settled and cannot be reversed.";
    await expect(rejected(answer(503, sentence))).rejects.toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual([sentence]);
  });

  // A 500 does not prove a write did not land, so the write arms must not carry retry advice.
  // The same sentence the buyer's and the admin's interceptors show: the clause that used to
  // follow ("if it is in the list, it went through") is true of a list action and false of the
  // writes this interceptor also sees - a product edit, a price change, an image upload - and
  // the interceptor cannot tell which one failed.
  const WRITE_LINE =
    "The server had a problem with that request. Nothing was confirmed, so check before sending it again.";

  for (const method of ["post", "put", "patch", "delete"]) {
    it(`tells a failed ${method.toUpperCase()} that nothing was confirmed, not to send it again`, async () => {
      const { toasts, rejected } = freshClient();
      await expect(rejected(answer(500, "Internal Server Error", method))).rejects.toBeTruthy();
      expect(toasts.map((t) => t.message)).toEqual([WRITE_LINE]);
    });
  }

  // The four write methods answer the same either way; this is the one shape where the local
  // list and the shared rule disagreed, and the shared rule is the safe side - a request that
  // is not a read may have changed something, so it is not told to send it again.
  it("treats a method that is neither a read nor one of the four writes as a write", async () => {
    const { toasts, rejected } = freshClient();
    await expect(rejected(answer(500, "Internal Server Error", "OPTIONS"))).rejects.toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual([WRITE_LINE]);
  });

  it("keeps the retry line on a read, where trying again cannot duplicate anything", async () => {
    const { toasts, rejected } = freshClient();
    await expect(rejected(answer(500, "Internal Server Error", "get"))).rejects.toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual([RETRY_LINE]);
  });

  it("still shows a route's own sentence on a failed write, because that sentence is the answer", async () => {
    const { toasts, rejected } = freshClient();
    const sentence = "That withdrawal is already settled and cannot be reversed.";
    await expect(rejected(answer(500, sentence, "post"))).rejects.toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual([sentence]);
  });

  it("keeps a 429's own sentence, the rate-limit default included, instead of a busy-server cause", async () => {
    const { toasts, rejected } = freshClient();
    await expect(rejected(answer(429, "Too many requests, please try again later."))).rejects.toBeTruthy();
    expect(toasts.map((t) => t.message)).toEqual(["Too many requests, please try again later."]);
  });
});
