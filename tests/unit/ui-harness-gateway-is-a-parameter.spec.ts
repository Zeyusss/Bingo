// The browser harness hardcoded its gateway at `http://localhost:8080`, and that is the whole
// reason it could not be run anywhere but CI: on the first sandbox it was tried on, 8080 is held by
// the runtime's own service, so the gateway exited EADDRINUSE, `/gateway-health` answered 404 from
// the wrong server, and seeding failed with a 403 that exists nowhere in this tree. A harness that
// can only run where one port happens to be free cannot be used to answer questions about the pages
// it checks - which is why its own comment could still say a case had never been seen to run.
//
// The default is the address CI has always used, so a run that sets nothing is byte-identical to
// the run it was. This case holds both directions against the harness's own line rather than
// against a copy of it: a copy would pass while the file drifted, which is the defect this file
// exists to stop.
//
// What it does not cover: the four sibling harnesses (`orders-actions-column.mjs`, `screens.mjs`,
// `queue-widths.mjs`, `click-flows.mjs`) still carry the fixed address, and this cut is one
// constant rather than a sweep. Nor does it cover `MAIL`, `USER_UI`, `SELLER_UI` and `ADMIN_UI` in
// the same file, which are still fixed for the same reason: they are not what blocked the run.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HARNESS = join(process.cwd(), "tests/ui/ui.mjs");
const source = readFileSync(HARNESS, "utf8");

/** The expression the harness assigns to GATEWAY, read from the file rather than restated here. */
const gatewayExpression = (): string => {
  const match = /^const GATEWAY = (.+);$/m.exec(source);
  if (!match) {
    throw new Error(
      "tests/ui/ui.mjs has no single-line `const GATEWAY = ...;`, so this case cannot see where " +
        "the harness's gateway comes from. Read the new form and say in this case how it is " +
        "resolved before trusting either assertion below.",
    );
  }
  return match[1];
};

/** The harness's own expression, evaluated against an environment this case controls. */
const resolveWith = (env: Record<string, string | undefined>): string =>
  new Function("process", `return (${gatewayExpression()});`)({ env });

describe("the UI harness's gateway", () => {
  it("is the address CI has always used when nothing sets it", () => {
    expect(resolveWith({})).toBe("http://localhost:8080");
  });

  it("is UI_GATEWAY when that is set, so the harness can run where 8080 is taken", () => {
    expect(resolveWith({ UI_GATEWAY: "http://127.0.0.1:18080" })).toBe("http://127.0.0.1:18080");
  });

  it("spells the default once, so the constant cannot come back beside the parameter", () => {
    // A second copy is how this fails quietly: the harness would read the variable for its own
    // requests while some other line kept the fixed address, and only one of them would move.
    expect(source.split('"http://localhost:8080"').length - 1).toBe(1);
  });
});
