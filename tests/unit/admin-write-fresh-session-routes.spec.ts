// The rule is written at the top of isAuthenticatedFresh.ts: a fresh session on
// the sensitive routes, admin actions among them. Twenty admin writes were
// registered without it across four route files, and the omission landed hardest
// on the money. This reads the route tables and fails on any admin write that does
// not carry the fresh guard, so the next one cannot slip in unnoticed.
import fs from "fs";
import path from "path";

const ROUTE_FILES = [
  "apps/admin-service/src/routes/admin.routes.ts",
  "apps/order-service/src/routes/order.routes.ts",
  "apps/product-service/src/routes/product.routes.ts",
  "apps/product-service/src/routes/abandoned-cart.routes.ts",
  "apps/blog-service/src/routes/blog.routes.ts",
];

const ROOT = path.resolve(__dirname, "../..");
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

type Route = { where: string; method: string; chain: string };

const routesIn = (file: string): Route[] => {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const out: Route[] = [];
  const pattern = /router\s*\.\s*(get|post|put|patch|delete)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const end = text.indexOf(");", match.index);
    const chain = text.slice(match.index, end === -1 ? undefined : end);
    const line = text.slice(0, match.index).split("\n").length;
    out.push({ where: `${file}:${line}`, method: match[1].toUpperCase(), chain });
  }
  return out;
};

const routes = ROUTE_FILES.flatMap(routesIn);
const adminWrites = routes.filter((r) => WRITE_METHODS.includes(r.method) && r.chain.includes("isAdmin"));

it("reads a route table big enough to police", () => {
  expect(routes.length).toBeGreaterThan(80);
  expect(adminWrites.length).toBeGreaterThanOrEqual(20);
});

it("gives every admin write a fresh session", () => {
  const missing = adminWrites
    .filter((r) => !r.chain.includes("isAuthenticatedFresh"))
    .map((r) => `${r.where} ${r.method}`);

  expect(missing).toEqual([]);
});
