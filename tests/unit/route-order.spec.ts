// A parameter route registered before a literal sibling of the same method
// swallows it: PUT /sliders/:sliderId took "reorder" as an id, so the admin
// slider reorder answered 400 for every call. This reads every route file and
// fails when a literal path comes after a parameter path that would match it.
import fs from "fs";
import path from "path";

const appsDir = path.join(__dirname, "../../apps");
const files: string[] = [];
for (const app of fs.readdirSync(appsDir)) {
  const dir = path.join(appsDir, app, "src", "routes");
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".ts") && !f.endsWith(".d.ts")) files.push(path.join(dir, f));
}

const routesIn = (file: string) => {
  const text = fs.readFileSync(file, "utf8");
  const out: Array<{ method: string; route: string }> = [];
  const re = /router\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])([^"'`]+)\2/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ method: m[1], route: m[3] });
  return out;
};

const matches = (pattern: string, literal: string) => {
  const p = pattern.split("/");
  const l = literal.split("/");
  return p.length === l.length && p.every((seg, i) => seg.startsWith(":") || seg === l[i]);
};

it("finds the route files", () => {
  expect(files.length).toBeGreaterThan(5);
});

it.each(files.map((f) => [path.relative(appsDir, f), f]))("%s has no parameter route ahead of a literal one", (_name, file) => {
  const routes = routesIn(file);
  const shadowed: string[] = [];
  routes.forEach((later, j) => {
    if (later.route.includes(":")) return;
    routes.slice(0, j).forEach((earlier) => {
      if (earlier.method === later.method && earlier.route.includes(":") && matches(earlier.route, later.route)) {
        shadowed.push(`${later.method.toUpperCase()} ${later.route} is shadowed by ${earlier.route}`);
      }
    });
  });
  expect(shadowed).toEqual([]);
});
