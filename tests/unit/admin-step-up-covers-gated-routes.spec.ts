// Every route that asks for a code has a control that can send one.
//
// #2290 put requireRecentAdminMfa on nine more routes and wired the prompt on three screens,
// which left operators pressing buttons whose writes the server refuses with a 403 and no
// field to enter the code it asks for. The guard and the prompt drifted apart because nothing
// tied them together: this spec reads the route file, finds every route that carries the guard,
// and requires an admin-UI call site that goes through withStepUp - or an entry in
// SERVER_ONLY saying, in so many words, that no screen calls it.
//
// It fails on a call site that is missing the wrapper, and it fails on a gated route that has
// no call site and no recorded reason. Both are the same defect seen from either end.
import fs from "fs";
import path from "path";

const root = process.cwd();
const ROUTE_FILES = [
  path.join(root, "apps/order-service/src/routes/order.routes.ts"),
  path.join(root, "apps/admin-service/src/routes/admin.routes.ts"),
];
const UI_ROOT = path.join(root, "apps/admin-ui/src");

/** Gated routes no admin screen calls: they are driven by a script or by the case workflow. */
const SERVER_ONLY: Record<string, string> = {
  "/resolve-delivery-dispute/:orderId": "the dispute is resolved from the case, not from a control",
  "/admin-close-uncollected-cod/:orderId": "no control; a COD row is closed from the reconciliation screen",
  "/admin-cancel-order/:orderId": "no control on a screen",
  "/admin-cash-remitted/:orderId": "no control on a screen",
  "/add-new-admin": "no control on a screen; the users screen mints an admin by promoting a seller",
  // The four below are routes this ladder and the cuts that follow it expose before their screens:
  // each one's screen is a cut of its own, named in that cut's body. Until it lands the route is
  // written from an operator's tool, and an entry here says so rather than leaving the guard to
  // rediscover it as a missing button on a screen that was never built.
  "/trust-ladder": "no control yet; the admin card for the four ladder settings is a separate cut",
  "/sellers/:sellerId/release-delay": "no control yet; the same admin card, which is a separate cut",
  "/payout-destinations/:methodId/release": "no control yet; the release screen is a separate cut",
  "/cash-on-delivery": "no control yet; the platform switch is written through the route until its admin card lands",
};

/** Routes the case panel reaches through one dynamic path (`cases/${id}/${action}`). */
const VIA_CASE_PANEL = new Set([
  "/cases/:id/decision",
  "/cases/:id/reopen",
  "/cases/:id/settle-refund",
  "/cases/:id/clear-refund-owed",
  "/cases/:id/payout-not-recorded",
]);

const gatedRoutes = (): string[] => {
  // Comments stripped first: the file explains the guard in prose beside the routes that do
  // not carry it, and reading a comment as a registration would invent routes.
  const source = ROUTE_FILES.map((file) => fs.readFileSync(file, "utf8")).join("\n")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const out: string[] = [];
  const starts = [...source.matchAll(/router\.(?:get|post|put|patch|delete)\(/g)];
  for (const match of starts) {
    const from = match.index ?? 0;
    // A registration ends where its own parentheses close, which is the same line for the
    // one-line routes and several lines down for the wrapped ones.
    let depth = 0;
    let end = from;
    for (let i = source.indexOf("(", from); i < source.length; i += 1) {
      if (source[i] === "(") depth += 1;
      if (source[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const block = source.slice(from, end + 1);
    if (!block.includes("requireRecentAdminMfa")) continue;
    const route = block.match(/router\.\w+\(\s*"([^"]+)"/);
    if (route) out.push(route[1]);
  }
  return out;
};

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

/** A route path as a matcher against a URL an admin-ui call site builds. */
const routeMatcher = (route: string): RegExp => {
  const parts = route
    .split("/")
    .filter(Boolean)
    .map((segment) =>
      segment.startsWith(":")
        ? "[^/\"'`]+"
        : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
  return new RegExp(parts.join("/"));
};

/** Calls that change something, with the file and line they sit on. */
const writeCalls = (): { file: string; line: number; url: string; wrapped: boolean }[] => {
  const calls: { file: string; line: number; url: string; wrapped: boolean }[] = [];
  for (const file of walk(UI_ROOT)) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, index) => {
      if (!/axiosInstance\.(post|put|patch|delete)/.test(text)) return;
      // The URL is on this line or the next one, and the wrapper sits above the call.
      const window = [text, lines[index + 1] ?? ""].join("\n");
      const url = window.match(/[`"']([^`"']*(?:api\/)[^`"']*)[`"']/);
      if (!url) return;
      const above = lines.slice(Math.max(0, index - 14), index + 1).join("\n");
      calls.push({
        file: path.relative(root, file),
        line: index + 1,
        url: url[1],
        wrapped: above.includes("withStepUp("),
      });
    });
  }
  return calls;
};

describe("the admin UI can answer every code the money routes ask for", () => {
  const routes = gatedRoutes();
  const calls = writeCalls();

  it("finds the gated routes rather than an empty list", () => {
    expect(routes.length).toBeGreaterThanOrEqual(16);
    expect(routes).toContain("/admin-clear-reconciliation/:orderId");
    expect(routes).toContain("/admin/seller-withdrawals/:id/verify-account");
  });

  it("wraps every call site that reaches a gated route", () => {
    const unwrapped: string[] = [];
    for (const route of routes) {
      const matcher = routeMatcher(route);
      for (const call of calls) {
        if (!matcher.test(call.url)) continue;
        if (!call.wrapped) unwrapped.push(`${call.file}:${call.line} -> ${route}`);
      }
    }
    expect(unwrapped).toEqual([]);
  });

  it("has a control for every gated route, or a recorded reason it has none", () => {
    const covered = new Set<string>();
    for (const route of routes) {
      const matcher = routeMatcher(route);
      if (calls.some((call) => call.wrapped && matcher.test(call.url))) covered.add(route);
    }
    const missing = routes.filter(
      (route) =>
        !covered.has(route) &&
        !SERVER_ONLY[route] &&
        !VIA_CASE_PANEL.has(route),
    );
    expect(missing).toEqual([]);
  });

  it("reaches the case actions through the wrapped panel path", () => {
    const panel = fs.readFileSync(
      path.join(root, "apps/admin-ui/src/app/order/[id]/CaseRefundPanel.tsx"),
      "utf8",
    );
    expect(panel).toMatch(/withStepUp\(stepUpPrompt/);
    expect(panel).toMatch(/cases\/\$\{[^}]+\}\/\$\{[^}]+\}/);
  });
});
