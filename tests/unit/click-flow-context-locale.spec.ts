// The browser flows run in a locale they set, not the one the runner happens to have.
//
// `ui-e2e.yml` pins LANG/LC_ALL to C.UTF-8 so the shell and the CLIs agree on UTF-8. Chromium takes
// its default locale from LANG, "C" is not a valid ICU locale, and every default-locale Intl call in
// the admin bundle throws "Incorrect locale information provided" - `value.toLocaleString()` in
// MetricCard, `new Intl.DateTimeFormat(undefined, ...)` in MetricsOverview, and the date calls in the
// security page and the abandonment funnel. The throw lands during render, the page re-renders, and
// on the loggers page the log viewer's sockets arrive after the flow's window has closed.
//
// Six of the last 45 master ui-e2e runs failed that way, and the failure block's probe is what showed
// the page error behind it: three sockets the flow did see, and a handshake through the gateway that
// answered "open". So the context sets its own locale, and this pins that both context creations do
// it - a refactor that drops the option silently brings the flake back, and nothing else in the tree
// would notice.
//
// Read from the source, not driven: importing the file runs its flows against a browser and a
// database. What is pinned is the wiring; only a real run proves the page stops throwing.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(__dirname, "../../tests/ui/click-flows.mjs"), "utf8");

describe("the browser contexts the flows run in", () => {
  it("sets a locale on every context it creates", () => {
    const created = source.match(/browser\.newContext\([^)]*\)/g) ?? [];
    expect(created.length).toBeGreaterThanOrEqual(2);
    for (const call of created) {
      expect(call).toContain('locale: "en-US"');
    }
  });

  it("pins the locale where the flows and the warm-up each create their context", () => {
    // Named rather than counted: the two places are a flow and the warm-up, and a third context
    // added without a locale would be caught above but this says which two exist today.
    expect(source).toContain('browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-US" })');
    expect(source).toContain('browser.newContext({ locale: "en-US" })');
  });

  it("leaves the workflow's own locale pin alone", () => {
    // C.UTF-8 is there for the shell and the CLIs, and it is correct for them: the browser is the
    // one consumer that cannot take it, so it is fixed at the browser, not by changing the pin.
    const workflow = readFileSync(join(__dirname, "../../.github/workflows/ui-e2e.yml"), "utf8");
    expect(workflow).toContain("LANG: C.UTF-8");
    expect(workflow).toContain("LC_ALL: C.UTF-8");
  });
});
