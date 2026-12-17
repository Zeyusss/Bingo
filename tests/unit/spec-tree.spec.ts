import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { hrefIsServed, phraseIsWritten, routeSegmentsOf } from "@packages/utils/spec-tree";

/**
 * The helper is only worth a spec if it can be wrong, so every case here is a shape the real
 * trees have: a route group that is not a segment, a dynamic child, an href this app does not
 * own, a phrase that only the spec carries, and a phrase that only a test file carries.
 */
let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec-tree-"));
  // seller-ui's shape: a route group wrapping the pages, one dynamic child, one plain dir.
  mkdirSync(join(root, "app/(routes)/contact"), { recursive: true });
  mkdirSync(join(root, "app/(routes)/order/[orderId]"), { recursive: true });
  mkdirSync(join(root, "app/dashboard"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "app/(routes)/contact/page.tsx"), "export default () => null;\n");
  writeFileSync(
    join(root, "src/card.tsx"),
    'const line = "This order is not covered by the return policy it was sold under.";\n',
  );
  writeFileSync(
    join(root, "tests/only-a-spec.spec.ts"),
    'expect(screen.queryByText("A phrase only the spec carries")).toBeNull();\n',
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("routeSegmentsOf", () => {
  it("reads the pages a route group wraps and keeps a dynamic child as it is written", () => {
    expect([...routeSegmentsOf(join(root, "app"))].sort()).toEqual(["contact", "dashboard", "order"]);
  });
});

describe("hrefIsServed", () => {
  const app = () => join(root, "app");

  it("serves a page behind a route group, with or without a query string", () => {
    expect(hrefIsServed(app(), "/contact")).toBe(true);
    expect(hrefIsServed(app(), "/contact?topic=refund")).toBe(true);
  });

  it("serves a dynamic child's filled segment", () => {
    expect(hrefIsServed(app(), "/order/order-aaaaaa")).toBe(true);
  });

  it("does not serve a first segment the app has no page for", () => {
    expect(hrefIsServed(app(), "/support")).toBe(false);
  });

  it("leaves an href this app does not own alone", () => {
    expect(hrefIsServed(app(), "https://example.test/support")).toBe(true);
    expect(hrefIsServed(app(), "mailto:support@example.test")).toBe(true);
    expect(hrefIsServed(app(), "#top")).toBe(true);
    expect(hrefIsServed(app(), "")).toBe(true);
  });
});

describe("phraseIsWritten", () => {
  it("finds a sentence the source still carries", () => {
    expect(
      phraseIsWritten([root], "not covered by the return policy it was sold under"),
    ).toBe(true);
  });

  it("does not count the spec that asserts the phrase", () => {
    expect(phraseIsWritten([root], "A phrase only the spec carries")).toBe(false);
  });

  it("answers false for an empty phrase rather than for every line", () => {
    expect(phraseIsWritten([root], "")).toBe(false);
  });

  it("reads source under a directory named build, because a build name is not a build tool's", () => {
    // The hole this closes: `build` was skipped by name at any depth, and apps/admin-ui/src/build
    // exists in this tree today. Authored source placed there would have been invisible to every
    // absence assertion, which is the one failure a reading whose job is not to miss things must
    // not have. `dist`, `.next` and `.turbo` stay skipped because they are written by a build.
    mkdirSync(join(root, "src/build"), { recursive: true });
    writeFileSync(join(root, "src/build/card.tsx"), 'const line = "A phrase an app owns";\n');
    expect(phraseIsWritten([root], "A phrase an app owns")).toBe(true);
  });

  it("still skips a __tests__ directory beside the source", () => {
    mkdirSync(join(root, "src/__tests__"), { recursive: true });
    writeFileSync(
      join(root, "src/__tests__/only-a-test.ts"),
      'expect(screen.queryByText("A phrase only a test carries")).toBeNull();\n',
    );
    expect(phraseIsWritten([root], "A phrase only a test carries")).toBe(false);
  });
});
