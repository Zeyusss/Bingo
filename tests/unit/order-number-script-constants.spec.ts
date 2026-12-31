// The scripts that create the guard and fill the old rows run on bare `node`, so they cannot
// import the TypeScript constants they have to agree with. They duplicate three values - the
// prefix, where the sequence starts and the counter's id - and this is what keeps the copies
// from drifting: a script that numbers from 1, or seeds a counter the checkout never reads,
// would run green and put the wrong labels on real orders.
import fs from "node:fs";
import path from "node:path";
import {
  ORDER_NUMBER_COUNTER_ID,
  ORDER_NUMBER_PREFIX,
  ORDER_NUMBER_START,
} from "@packages/utils/order-number";

const ROOT = path.join(__dirname, "..", "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, "scripts", file), "utf8");

const SCRIPTS = ["create-order-number-index.mjs", "backfill-order-numbers.mjs"];

// Row 4327: the raise's sentence lives in the helper now, so this spec reads that file as text
// too. Written as one literal path so scripts/spec-text-reads.js can resolve it and select this
// spec when the helper changes - a path built from variables is a read nothing can follow.
const HELPER_SOURCE = fs.readFileSync(
  path.join(ROOT, "scripts/lib/order-number-counter.js"),
  "utf8",
);

it.each(SCRIPTS)("%s agrees with the app on the prefix, the start and the counter", (file) => {
  const source = read(file);
  expect(source).toContain(`const ORDER_NUMBER_PREFIX = "${ORDER_NUMBER_PREFIX}"`);
  expect(source).toContain(`const ORDER_NUMBER_START = ${ORDER_NUMBER_START}`);
  expect(source).toContain(`const COUNTER_ID = "${ORDER_NUMBER_COUNTER_ID}"`);
});

it("the index script names the index the boot check looks for", () => {
  // The name is not what the boot check matches on - it matches by shape, so a hand-written
  // index passes - but the script and the check disagreeing about it would mean one of them
  // was edited without the other, which is worth failing on.
  const source = read("create-order-number-index.mjs");
  const check = fs.readFileSync(
    path.join(ROOT, "apps/order-service/src/utils/order-number-index.ts"),
    "utf8",
  );
  const name = /export const ORDER_NUMBER_INDEX = "([^"]+)"/.exec(check)?.[1];
  expect(name).toBeTruthy();
  expect(source).toContain(`const INDEX_NAME = "${name}"`);
});

it("the scripts create the guard over the rows that carry a number, never over all of them", () => {
  // The partial filter is the whole reason a script exists instead of a schema line: without
  // it, every legacy order collides on null and the index cannot be built.
  expect(read("create-order-number-index.mjs")).toContain('partialFilterExpression: { orderNumber: { $gt: "" } }');
});

it("seeds the counter from the highest NUMBER on an order, not from the start of the sequence", () => {
  // Seeding 1000 on an absent counter is only safe on a database with no orders. The boot check
  // recovers from the highest number and leaves an existing counter alone, so a script that wrote
  // 1000 over populated data would put the sequence below numbers already in use, and every
  // checkout after it would be refused by the index the script had just built.
  const source = read("create-order-number-index.mjs");
  expect(source).toContain("recoverSequence");
  // Numerically: ORD-9999 sorts above ORD-10000 as a string, and a $max over the label would
  // answer 9999 on a database that has reached 10000.
  expect(source).toContain("$max: { $cond: ['$shaped', '$seq', null] }");
  expect(source).toContain("$convert");
  expect(source).not.toContain("$max: '$orderNumber'");
  // And the insert is the recovered value, not the constant.
  expect(source).toContain("seq: recovered");
});

it("checks the whole label, and catches a counter up to the orders rather than leaving it behind", () => {
  const source = read("create-order-number-index.mjs");
  // The same two facts the boot check is held to: a canonical label, and a counter raised to the
  // high-water instead of left alone when it is behind the data.
  expect(source).toContain("^ORD-[1-9][0-9]*$");
  expect(source).toContain("seq: { $lt: highest }");
  // Row 4327: the raise's sentence moved into the helper, because it is two sentences now - one
  // for a raise this run made and one for a counter another run had already raised - and a case
  // drives both there. The script still has to reach it, so the pin follows the sentence and the
  // script is pinned to the import that gets it.
  expect(source).toContain("raiseLine");
  expect(HELPER_SOURCE).toContain("has been raised to");
});
