import fs from "fs";
import path from "path";
import { collectResponses } from "../../scripts/error-census";

// docs/api-errors.md is the rule this holds: every failure is JSON carrying a message a
// client can show, and a 429 carries Retry-After in the header. The tree answers in four
// shapes today and that is tolerated; what is not tolerated is a failure with nothing to
// show the person reading it, which is how five storefront tracking responses and two
// checkout responses shipped with no sentence at all.
//
// Two bodies are contracts with something that is not a client of ours and keep their own
// shape: the Stripe webhook's ack and the health probe.
const EXEMPT = new Set(["webhook-ack", "health-probe"]);

const root = path.join(__dirname, "../..");
const responses = collectResponses();

const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8").split("\n");

describe("error envelope", () => {
  it("reads the failure responses in the tree", () => {
    // A parser that silently matched nothing would pass every rule below.
    expect(responses.length).toBeGreaterThan(250);
    expect(responses.filter((r) => r.status === "429").length).toBeGreaterThanOrEqual(9);
  });

  it("gives every failure a message a client can show", () => {
    const missing = responses
      .filter((r) => !EXEMPT.has(r.shape))
      .filter((r) => !/\bmessage\b/.test(r.body))
      .map((r) => `${r.file}:${r.line} answers ${r.status} with ${r.body.slice(0, 90)}`);
    expect(missing).toEqual([]);
  });

  it("sends Retry-After on every 429", () => {
    const missing: string[] = [];
    for (const r of responses.filter((res) => res.status === "429")) {
      // The header is set immediately before the response in every case, so the
      // window is small on purpose: a Retry-After somewhere else in the file is not
      // the one this 429 sends.
      const window = read(r.file)
        .slice(Math.max(0, r.line - 20), r.line)
        .join("\n");
      if (!/Retry-After/i.test(window)) missing.push(`${r.file}:${r.line} answers 429 with no Retry-After`);
    }
    expect(missing).toEqual([]);
  });

  it("gives every 429 a code a client can act on", () => {
    const missing = responses
      .filter((r) => r.status === "429" && !/\bcode\s*:/.test(r.body))
      .map((r) => `${r.file}:${r.line} answers 429 with ${r.body.slice(0, 90)}`);
    expect(missing).toEqual([]);
  });
});
