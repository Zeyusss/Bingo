// Every proxy mount keeps its own error handler, which is what lets the gateway's catch-all say
// nothing was done.
//
// `apps/api-gateway/src/utils/edge-refusal-copy.ts` tells a person "nothing was done with it" on
// the catch-all arm. That is true only while every mount answers its own upstream failures:
// `makeProxyOptions` sets `proxyErrorHandler`, so a timeout or a reset upstream answers 502 or 504
// from proxy-errors.ts with the sentences that separate "changed nothing" from "may still be
// completing". The moment a mount is added without one, a failed upstream call falls through to
// the catch-all and the buyer is told nothing happened when the request may have been carried out.
//
// The property is in the source rather than in a running server: main.ts boots listeners and
// reads its own config, so this reads the file the way the repo's other source guards do.
import { readFileSync } from "fs";
import { join } from "path";

const SOURCE = readFileSync(join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8");

/** Every `proxy(` call, with the text of the call's own arguments. */
const mounts = (): string[] => {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const at = SOURCE.indexOf("proxy(", from);
    if (at === -1) break;
    // The call's arguments run to the closing parenthesis at the same depth.
    let depth = 0;
    let end = at;
    for (let i = at + "proxy(".length - 1; i < SOURCE.length; i += 1) {
      if (SOURCE[i] === "(") depth += 1;
      else if (SOURCE[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    calls.push(SOURCE.slice(at, end + 1));
    from = end + 1;
  }
  return calls;
};

describe("the gateway's proxy mounts", () => {
  it("are found at all, so an empty walk cannot pass", () => {
    expect(mounts().length).toBeGreaterThan(10);
  });

  it("each carry an error handler, directly or through makeProxyOptions", () => {
    for (const call of mounts()) {
      const has = call.includes("proxyErrorHandler") || call.includes("makeProxyOptions(");
      expect({ call: call.slice(0, 120), has }).toEqual({ call: call.slice(0, 120), has: true });
    }
  });

  it("build their options in one place, which is what sets the handler", () => {
    const factory = SOURCE.slice(SOURCE.indexOf("const makeProxyOptions"));
    expect(factory.slice(0, 400)).toContain("proxyErrorHandler: makeProxyErrorHandler(");
  });
});
