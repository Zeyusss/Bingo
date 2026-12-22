// The e2e stack serves all three UIs with `next dev`, and the query devtools launcher is a fixed
// button in the bottom-right corner that takes the pointer from whatever is under it. It covered the
// floating cart button on the user UI: a browser flow's click was intercepted by the launcher's own
// svg until its 15s timeout, and 41 consecutive master heads were red for an overlay rather than for
// a missing button. Nothing in that red named the launcher - it was found by ruling the gates out.
//
// So the launcher mounts only when a build asks for it by name, and this case holds the three places
// that could put it back: the gate in each app's provider, the e2e workflow's environment, and the
// flow's own refusal to measure a page it covers.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

const PROVIDERS = [
  "apps/user-ui/src/app/providers.tsx",
  "apps/admin-ui/src/provider.tsx",
  "apps/seller-ui/src/app/provider.tsx",
];
const UI_E2E = ".github/workflows/ui-e2e.yml";
const CLICK_FLOWS = "tests/ui/click-flows.mjs";

describe("the query devtools launcher stays out of the e2e stack", () => {
  it("mounts only behind an explicit flag, in every app that mounts it", () => {
    for (const file of PROVIDERS) {
      const source = read(file);
      // The flag, not NODE_ENV alone: `next dev` answers "development" for a run nobody is debugging.
      expect({ file, gate: source.includes("process.env.NEXT_PUBLIC_QUERY_DEVTOOLS === \"1\"") }).toEqual({
        file,
        gate: true,
      });
      // And the launcher is still gated at all, so a change that drops the condition reds here.
      const mount = source.slice(source.indexOf("<ReactQueryDevtools"), source.indexOf("<ReactQueryDevtools") + 200);
      expect({ file, gated: /NEXT_PUBLIC_QUERY_DEVTOOLS/.test(source.slice(0, source.indexOf("<ReactQueryDevtools"))) }).toEqual({
        file,
        gated: true,
      });
      expect(mount).toContain("<ReactQueryDevtools");
    }
  });

  it("is not switched on by the workflow that serves the stack", () => {
    const workflow = read(UI_E2E);
    // The bare name, not one spelling of it: this file already sets env in a job-level block
    // (`NODE_ENV: "development"`), so `NEXT_PUBLIC_QUERY_DEVTOOLS: "1"` would mount the overlay in
    // the one environment these flows measure while an `=1`-only assertion stayed green.
    expect(workflow).not.toContain("NEXT_PUBLIC_QUERY_DEVTOOLS");
    // And the stack is still served in development mode, which is why the flag is needed at all.
    expect(workflow).toContain("npx next dev");
  });

  it("is refused by the flows rather than clicked through", () => {
    const flows = read(CLICK_FLOWS);
    // A flow that clicks with force, or dispatches the event, measures the overlay's absence and not
    // the button - so the page is refused, once, where every flow opens a page.
    expect(flows).toContain(".tsqd-parent-container");
    expect(flows).toContain("assertNoDevtoolsOverlay(p, url)");
    const open = flows.slice(flows.indexOf("const open = async"), flows.indexOf("const open = async") + 500);
    expect(open).toContain("assertNoDevtoolsOverlay");
    // The shape the refusal needs to work, not only the strings: a body that returned false would
    // satisfy a `toContain` on the selector and never refuse anything, so the read is pinned where
    // it happens and the branch it guards is pinned as written.
    const guard = flows.slice(flows.indexOf("const assertNoDevtoolsOverlay"), flows.indexOf("const open = async"));
    expect(guard).toContain("const mounted = await p");
    expect(guard).toMatch(/evaluate\(\(\) => Boolean\(document\.querySelector\("\.tsqd-parent-container"\)\)\)/);
    expect(guard).toContain("if (mounted) {");
    expect(guard).toContain("throw new Error(");
    // No escape hatches: neither of these would make the button clickable in a real browser.
    expect(flows).not.toMatch(/\.click\(\{[^}]*force:\s*true/);
    expect(flows).not.toContain("dispatchEvent(new MouseEvent");
  });
});
