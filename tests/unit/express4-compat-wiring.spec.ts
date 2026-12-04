import fs from "fs";
import path from "path";

// Every service that parses request bodies must call applyExpress4Compat after its parsers,
// otherwise Express 5 changes query parsing and leaves req.body undefined.
// api-gateway only proxies (it does not read query or body fields), so it is the one exception.
const appsDir = path.join(__dirname, "../../apps");
const EXEMPT = new Set(["api-gateway"]);

const services = fs
  .readdirSync(appsDir)
  .map((name) => ({ name, main: path.join(appsDir, name, "src/main.ts") }))
  .filter((s) => fs.existsSync(s.main));

describe("applyExpress4Compat wiring", () => {
  it("finds the services", () => {
    expect(services.length).toBeGreaterThanOrEqual(10);
  });

  for (const { name, main } of services) {
    const src = fs.readFileSync(main, "utf8");
    const usesParsers = /express\.json\(/.test(src);
    if (!usesParsers || EXEMPT.has(name)) continue;

    it(`${name} calls applyExpress4Compat after its body parsers`, () => {
      const calls = [...src.matchAll(/applyExpress4Compat\(app\)/g)];
      expect(calls).toHaveLength(1);
      expect(src).toMatch(/import \{ applyExpress4Compat \} from "@packages\/middleware\/express4-compat"/);
      const lastParser = Math.max(
        ...[...src.matchAll(/app\.use\(\s*(express\.json|express\.urlencoded)\(/g)].map((m) => m.index as number)
      );
      expect(lastParser).toBeGreaterThanOrEqual(0);
      expect(calls[0].index as number).toBeGreaterThan(lastParser);
    });
  }

  it("only the gateway is exempt", () => {
    const exempt = services.filter((s) => EXEMPT.has(s.name)).map((s) => s.name);
    expect(exempt).toEqual(["api-gateway"]);
  });
});
