// The route-tree helper's own table.
//
// This is the judgement `recent-orders-links-resolve.spec.tsx` made for one card, lifted so the
// sweep the register asks for (todo-01M9WMH5JZDKAEANQMTBV7HZWJ) can ask the same question of every
// control without a second implementation. The cases below are the rules it encodes, one each,
// because a helper whose rules are only exercised through its first caller is a helper nobody can
// change safely.
//
// Fixture trees are built in a temp directory rather than committed: the shapes that matter here
// (a private folder, a parallel slot, an optional catch-all) do not exist in any of the three apps
// today, so a case built on the real trees would silently stop testing them the moment one is
// removed - and would be testing the apps rather than the helper.
import fs from "fs";
import os from "os";
import path from "path";
import { routeTree, resolveTarget } from "../../scripts/lib/route-tree";

const ROOT = path.join(__dirname, "..", "..");

/** Build a fixture app directory from a list of file paths under it, and hand back its app dir. */
const fixture = (files: string[]): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "route-tree-"));
  for (const file of files) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "export default function Page() { return null; }\n");
  }
  return dir;
};

const trees: string[] = [];
const build = (files: string[]): string => {
  const dir = fixture(files);
  trees.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of trees) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the route tree it reads", () => {
  it("counts a page, not a folder, and not a private one", () => {
    const dir = build([
      "app/page.tsx",
      "app/dashboard/orders/page.tsx",
      "app/dashboard/_internal/page.tsx",
      "app/assets/logo.txt",
    ]);
    const tree = routeTree(path.join(dir, "app"));
    expect([...tree.pages].sort()).toEqual([[], ["dashboard", "orders"]].sort());
    expect(tree.unreadable).toEqual([]);
  });

  it("flattens a group and a parallel slot out of the URL", () => {
    const dir = build([
      "app/(routes)/profile/page.tsx",
      "app/(routes)/shop/[id]/page.tsx",
      "app/@modal/login/page.tsx",
    ]);
    const tree = routeTree(path.join(dir, "app"));
    expect([...tree.pages].sort()).toEqual([["login"], ["profile"], ["shop", "[id]"]].sort());
  });

  it("records a route handler apart from a page, because a handler answers a request but is not one", () => {
    const dir = build(["app/api/contact/route.ts", "app/contact/page.tsx"]);
    const tree = routeTree(path.join(dir, "app"));
    expect(tree.pages).toEqual([["contact"]]);
    expect(tree.handlers).toEqual([["api", "contact"]]);
  });
});

describe("what a destination is, against one tree", () => {
  const dir = build([
    "app/page.tsx",
    "app/dashboard/orders/page.tsx",
    "app/order/[id]/page.tsx",
    "app/docs/[...slug]/page.tsx",
    "app/wiki/[[...slug]]/page.tsx",
    "app/_hidden/page.tsx",
    "app/api/contact/route.ts",
  ]);
  const tree = routeTree(path.join(dir, "app"));

  it("resolves a whole path, and refuses a prefix of one", () => {
    expect(resolveTarget(tree, "/dashboard/orders").verdict).toBe("resolves");
    // The whole-path rule, which #1848's first attempt at a route check got wrong: /dashboard is a
    // folder, not a page, and a guard that matched its first segment would call this served.
    expect(resolveTarget(tree, "/dashboard").verdict).toBe("missing");
    expect(resolveTarget(tree, "/dashboard/orders-archive").verdict).toBe("missing");
    expect(resolveTarget(tree, "/").verdict).toBe("resolves");
  });

  it("matches a dynamic segment as one segment, and a catch-all as the rest of the path", () => {
    expect(resolveTarget(tree, "/order/abc").verdict).toBe("resolves");
    expect(resolveTarget(tree, "/order").verdict).toBe("missing");
    expect(resolveTarget(tree, "/order/abc/items").verdict).toBe("missing");
    expect(resolveTarget(tree, "/docs/intro").verdict).toBe("resolves");
    expect(resolveTarget(tree, "/docs/intro/install").verdict).toBe("resolves");
    // A required catch-all needs at least one segment; the optional one does not.
    expect(resolveTarget(tree, "/docs").verdict).toBe("missing");
    expect(resolveTarget(tree, "/wiki").verdict).toBe("resolves");
    expect(resolveTarget(tree, "/wiki/a/b").verdict).toBe("resolves");
  });

  it("keeps a private folder out of the URL, and does not mistake a handler for a page", () => {
    expect(resolveTarget(tree, "/_hidden").verdict).toBe("missing");
    expect(resolveTarget(tree, "/hidden").verdict).toBe("missing");
    expect(resolveTarget(tree, "/api/contact").verdict).toBe("not-a-page");
  });

  it("refuses to judge what leaves the app, and says which", () => {
    for (const target of ["https://shop.example.test/product/x", "//shop.example.test/x", "mailto:a@b.test", "tel:+201000000000"]) {
      expect({ target, verdict: resolveTarget(tree, target).verdict }).toEqual({ target, verdict: "leaves-the-app" });
    }
  });

  it("calls a target that is not rooted at the app relative, rather than guessing a path", () => {
    // The shape a missing env var produced in the user UI: `undefined/signup` is rooted at whatever
    // page it sits on, so this helper cannot say whether it lands on a page.
    const resolution = resolveTarget(tree, "undefined/signup");
    expect(resolution.verdict).toBe("relative");
    expect(resolution.path).toBe("undefined/signup");
  });

  it("strips a query and hands the keys back, because existence is not sufficiency", () => {
    const resolution = resolveTarget(tree, "/dashboard/orders?tab=Orders#top");
    expect(resolution.verdict).toBe("resolves");
    expect(resolution.path).toBe("/dashboard/orders");
    // The second check the register asks for - whether the page renders that tab - is not this
    // helper's to make, so it returns the query rather than pretending to have judged it.
    expect(resolution.search).toBe("?tab=Orders");
  });

  it("calls an empty destination, an anchor and a non-string nothing to judge", () => {
    for (const target of ["", "   ", "#section", null, undefined, 42]) {
      expect({ target, verdict: resolveTarget(tree, target).verdict }).toEqual({ target, verdict: "not-a-target" });
    }
  });
});

describe("the three apps, as they are", () => {
  it("resolves admin-ui's orders list and refuses a path it does not serve", () => {
    const tree = routeTree(path.join(ROOT, "apps", "admin-ui", "src", "app"));
    expect(tree.pages.length).toBeGreaterThan(3);
    expect(tree.unreadable).toEqual([]);
    expect(resolveTarget(tree, "/dashboard/orders").verdict).toBe("resolves");
    expect(resolveTarget(tree, "/orders").verdict).toBe("missing");
  });

  it("answers per app, because the same path is a page in one and a 404 in another", () => {
    const admin = routeTree(path.join(ROOT, "apps", "admin-ui", "src", "app"));
    const seller = routeTree(path.join(ROOT, "apps", "seller-ui", "src", "app"));
    expect(resolveTarget(admin, "/dashboard/events").verdict).toBe("resolves");
    expect(resolveTarget(seller, "/dashboard/events").verdict).toBe("missing");
  });
});
