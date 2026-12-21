// The log-socket flow measures the page, not the sign-in before it.
//
// Flow 18 waits 90 seconds for the console's own `websocket` event. That waiter used to be created
// before `loginAdmin(p)`, and `loginAdmin` retries a rate-limited admin sign-in after a 65-second
// wait - so on a limited run the window was spent on the retry plus two page loads and expired
// before the loggers page was opened. The sockets then arrived just after it, which is exactly what
// the failure block's recorder printed on `d2423bcf` and `d4768f6c`: three `ws://localhost:8080/logs`
// events, `probe: open`, and an assertion that said the flow saw none.
//
// So the waiter is created after the sign-in returns, and this pins the order. A later edit that
// moves it back above `loginAdmin` leaves every case green - nothing else in the tree reads the
// order of two statements in a flow body - and brings back a failure that reads as a gateway problem.
//
// Read from the source: importing the file runs its flows against a browser and a database.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(__dirname, "../../tests/ui/click-flows.mjs"), "utf8");

const flowBody = (() => {
  const start = source.indexOf('await flow("admin: the log socket opens through the gateway and stays open"');
  expect(start).toBeGreaterThan(-1);
  // Up to the next flow, or the end of the file: this body is the last flow, so the tail is its own.
  const next = source.indexOf('await flow("', start + 1);
  return source.slice(start, next === -1 ? source.length : next);
})();

describe("the log-socket flow", () => {
  it("signs in before it starts waiting for the socket", () => {
    const signIn = flowBody.indexOf("await loginAdmin(p)");
    const waiter = flowBody.indexOf('p.waitForEvent("websocket"');

    expect(signIn).toBeGreaterThan(-1);
    expect(waiter).toBeGreaterThan(-1);
    // The order is the fix: a window that starts before the sign-in measures the rate-limit retry.
    expect(signIn).toBeLessThan(waiter);
  });

  it("opens the page after the waiter exists, so the event cannot be missed", () => {
    const waiter = flowBody.indexOf('p.waitForEvent("websocket"');
    const page = flowBody.indexOf("await open(p, `${ADMIN_UI}/dashboard/loggers`)");

    expect(waiter).toBeGreaterThan(-1);
    expect(page).toBeGreaterThan(waiter);
  });

  it("adds no second wait or retry around the socket", () => {
    // The fix is where the measurement starts, not a longer window and not a retry: a second wait
    // would make the flow measure its own scaffolding, which is the defect this replaced.
    expect(flowBody.match(/waitForEvent\("websocket"/g) ?? []).toHaveLength(1);
    // The one wait left is the five-second watch on a socket that opened and then closed, which is
    // an assertion about the page rather than scaffolding around it.
    expect(flowBody.match(/waitForTimeout\(/g) ?? []).toHaveLength(1);
    expect(flowBody).toContain("await p.waitForTimeout(5000);");
    // And nothing that re-introduces the sign-in retry inside the measured window.
    expect(flowBody).not.toContain("65000");
    expect(flowBody).not.toMatch(/retry/i);
  });
});
