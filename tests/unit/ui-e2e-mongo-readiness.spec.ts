// The ui-e2e flow's MongoDB wait, which used to be a fixed sleep.
//
// `rs.initiate` returns when the set is configured, not when it has a primary,
// and `rs.status().ok` answers 1 either way - so `sleep 5` plus one ok check
// reported green while the set was still electing, and the first transaction in
// the flows was what failed. e2e.yml was fixed to wait for the node to say it is
// the writable primary; ui-e2e.yml kept the old shape, so the two flows
// disagreed about what "ready" means and the slower one failed on a good build.
//
// This reads both workflow files, because the point is that they agree: a fix in
// one that leaves the other behind is how this comes back.
import fs from "fs";
import path from "path";

const read = (name: string) =>
  fs.readFileSync(path.join(__dirname, "../../.github/workflows", name), "utf8");

const FLOWS = ["e2e.yml", "ui-e2e.yml"];
const PRIMARY_WAIT = "db.hello().isWritablePrimary";
const NO_PRIMARY_ERROR = "the MongoDB replica set had no writable primary";

describe.each(FLOWS)("%s", (flow) => {
  const source = read(flow);

  it("waits for a writable primary rather than for a fixed sleep", () => {
    expect(source).toContain(PRIMARY_WAIT);
    // The loop that asks until it gets a primary, and the failure that names
    // what was waited for when it never arrives.
    expect(source).toContain(NO_PRIMARY_ERROR);
    expect(source).toMatch(/for i in \$\(seq 1 30\)/);
  });

  it("does not treat rs.status().ok as the readiness gate", () => {
    // rs.status() is still allowed as diagnostics inside the failure branch, but
    // the gate must not be an ok check: it answers 1 while the set elects.
    const gate = source
      .split("\n")
      .filter((line) => line.includes("rs.status().ok") && !line.trim().startsWith("#"))
      .filter((line) => !line.includes("|| true"));
    expect(gate).toEqual([]);
  });
});

it("does not put a fixed sleep between rs.initiate and the first thing that needs a primary", () => {
  const source = read("ui-e2e.yml");
  const initiate = source.indexOf("rs.initiate(");
  const wait = source.indexOf(PRIMARY_WAIT);
  expect(initiate).toBeGreaterThan(-1);
  expect(wait).toBeGreaterThan(initiate);
  // No bare `sleep 5` standing in for the wait between them.
  const between = source.slice(initiate, wait);
  expect(between).not.toMatch(/^\s*sleep \d+\s*$/m);
});
