// A logger mock that offers a method the real class does not have is a test that
// cannot fail. The refusal path in handlePaidOrderCannotComplete called
// `logger.warn(...)` while StructuredLogger has `warning`; the suite stayed green
// because that spec's mock carried `warn: jest.fn()`, and only `tsc` caught it.
// At runtime the call would have thrown inside a money path.
//
// Eighteen mocks carried `warn` and no production call site used it, so the name
// had been copied from mock to mock rather than written against the class. This
// pins the surface: a mock may offer only methods StructuredLogger has, which
// makes the next typo fail here instead of passing through a suite.
import fs from "fs";
import path from "path";
import { StructuredLogger } from "@packages/libs/logs/structured-logger";

const ROOTS = ["apps", "packages", "tests"];
// Built from parts so this file's own source cannot be mistaken for a mock of the
// logger it is checking.
const LOGGER_MODULE = ["structured", "logger"].join("-");
const THIS_FILE = "logger-mock-surface.spec.ts";

const realMethods = new Set(
  Object.getOwnPropertyNames(StructuredLogger.prototype).filter((name) => name !== "constructor"),
);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
};

/** Every `jest.mock(...)` call in a file whose module argument names the logger. */
const loggerMockCalls = (source: string): string[] => {
  const calls: string[] = [];
  const marker = "jest.mock(";
  let from = 0;
  for (;;) {
    const at = source.indexOf(marker, from);
    if (at === -1) return calls;
    from = at + marker.length;
    const argEnd = source.indexOf(")", from);
    const head = source.slice(from, argEnd === -1 ? source.length : argEnd);
    if (!head.includes(LOGGER_MODULE)) continue;
    let depth = 0;
    let i = at + "jest.mock".length;
    for (; i < source.length; i += 1) {
      if (source[i] === "(") depth += 1;
      else if (source[i] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    calls.push(source.slice(at, i + 1));
    from = i + 1;
  }
};

/** The method names a mock offers: every `name: jest.fn(...)` in the factory. */
const methodsOfferedBy = (call: string): string[] =>
  [...call.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*jest\.fn/g)].map((match) => match[1]);

const files = ROOTS.filter((root) => fs.existsSync(root))
  .flatMap((root) => walk(root))
  .filter((file) => !file.endsWith(THIS_FILE));

describe("a mock of the structured logger", () => {
  it("is found where this check expects it, so a moved file cannot make the check empty", () => {
    const found = files.flatMap((file) =>
      loggerMockCalls(fs.readFileSync(file, "utf8")).map(() => file),
    );
    expect(found.length).toBeGreaterThanOrEqual(50);
  });

  it("offers only methods the real logger has, so a typo cannot pass as a passing suite", () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const call of loggerMockCalls(fs.readFileSync(file, "utf8"))) {
        const unknown = methodsOfferedBy(call).filter((name) => !realMethods.has(name));
        if (unknown.length > 0) offenders.push(`${file}: ${unknown.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
