// Row 907: the fallback line built its format string by interpolating the
// logger's source into it and then passed the error as the one argument, so a
// source containing a percent sign ate the error. `console.error('[price%s] …',
// err)` prints the error's message where the source belongs and leaves the
// actual failure off the line entirely - the one place an operator reads when
// the log service is down.
//
// The source is now an argument, and this formats the recorded call the way the
// console does, so the assertion is about the line that would be printed rather
// than about the argument list.
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn() }));

import { format } from "util";
import { sendLog } from "@packages/libs/logs/send-logs";
import { StructuredLogger } from "@packages/libs/logs/structured-logger";

const send = sendLog as jest.Mock;

it("keeps a percent sign in the source from swallowing the error", async () => {
  send.mockRejectedValue(new Error("log service is down"));
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});

  await new StructuredLogger("pricing%s").error("charge failed");

  const printed = format(...(errorSpy.mock.calls[0] as [unknown, ...unknown[]]));
  expect(printed).toContain("[pricing%s]");
  expect(printed).toContain("log service is down");
});
