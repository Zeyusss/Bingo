// The fold is a reducer, and this file is what holds it to that.
//
// deriveOrderState answers the whole log; applyOrderEvent answers one event against the
// state before it. They must be the same function: the answer for a log and the ordered
// reduce over its events have to agree for every log, not for the ones a case happens to
// name. That is the property a projected state depends on - a writer that applies one
// event to a row's stored fields is only correct if the fold is exactly this reduce.
//
// The corpus is built from the fold's own kind list rather than from cases, so an arm
// added later is covered the day it lands. What it catches is the natural mistake: an arm
// that reads something outside its two arguments - the rest of the log, the row, a module
// value - which makes the fold answer differently from the reduce it claims to be.
import fs from "fs";
import path from "path";
import {
  applyOrderEvent,
  deriveOrderState,
  EMPTY_ORDER_STATE,
  KNOWN_ORDER_EVENT_KINDS,
  type OrderStateFields,
} from "@packages/utils/order-state";
import type { StoredOrderEvent } from "@packages/utils/order-state";

const AT = new Date("2026-12-01T10:00:00.000Z");

const event = (kind: string, seq: number, data: Record<string, any> = {}): StoredOrderEvent =>
  ({ kind, seq, at: AT, data } as any);

/** The reduce this file compares against, written the way a writer would: one event at a time. */
const reduceOf = (events: StoredOrderEvent[]): OrderStateFields =>
  [...events]
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    .reduce(applyOrderEvent, EMPTY_ORDER_STATE);

const log = (kinds: readonly string[]): StoredOrderEvent[] =>
  kinds.map((kind, index) => event(kind, index + 1));

const KINDS = KNOWN_ORDER_EVENT_KINDS as readonly string[];

describe("the fold equals the ordered reduce over its own events", () => {
  it("for every single kind", () => {
    for (const kind of KINDS) {
      const events = log([kind]);
      expect({ kind, state: deriveOrderState(events) }).toEqual({
        kind,
        state: { ...reduceOf(events), headline: deriveOrderState(events)!.headline },
      });
    }
  });

  it("for every ordered pair of kinds", () => {
    for (const first of KINDS) {
      for (const second of KINDS) {
        const events = log([first, second]);
        // The reduce first, deliberately: an arm that reads something the wrapper set
        // up would answer differently on the two sides of this comparison, and which
        // side runs first must not be able to hide that.
        const reduced = reduceOf(events);
        const derived = deriveOrderState(events)!;
        // One assertion per pair, naming the pair: a failure says which two events. The
        // comparison is structural, so a field's position in the object is not the test.
        expect({ pair: `${first} then ${second}`, state: derived }).toEqual({
          pair: `${first} then ${second}`,
          state: { ...reduced, headline: derived.headline },
        });
      }
    }
  });

  it("for a sample of three-event logs", () => {
    const step = Math.max(1, Math.floor((KINDS.length * KINDS.length) / 200));
    let checked = 0;
    for (let a = 0; a < KINDS.length; a += 1) {
      for (let b = 0; b < KINDS.length; b += step) {
        const third = KINDS[(a + b) % KINDS.length];
        const events = log([KINDS[a], KINDS[b], third]);
        const reduced = reduceOf(events);
        const derived = deriveOrderState(events)!;
        expect({ log: `${KINDS[a]}/${KINDS[b]}/${third}`, state: derived }).toEqual({
          log: `${KINDS[a]}/${KINDS[b]}/${third}`,
          state: { ...reduced, headline: derived.headline },
        });
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("gives the same answer for the same two arguments, whatever ran before", () => {
    // The arm cannot see the log, the row or the clock. A module value the wrapper sets
    // before reducing is exactly the leak this catches, and the shape of the check is what
    // makes it work: every answer is taken first, with nothing folded yet, and only then is
    // the same question asked again after long logs have been folded. A fresh module
    // instance per run, because the cases above have already folded logs and a leak they
    // triggered would make the "before" answer look settled.
    let mod: any;
    jest.isolateModules(() => {
      mod = require("@packages/utils/order-state");
    });
    const ask = (kind: string) => mod.applyOrderEvent(mod.EMPTY_ORDER_STATE, event(kind, 1));

    const before = new Map(KINDS.map((kind) => [kind, ask(kind)]));

    for (const kind of KINDS) mod.deriveOrderState(log([...KINDS, kind, ...KINDS]));

    for (const kind of KINDS) {
      expect({ kind, state: ask(kind) }).toEqual({ kind, state: before.get(kind) });
    }
  });

  it("reads by seq, not by the order the rows arrive in", () => {
    const ordered = [event("order_placed", 1), event("payment_settled", 2), event("shipped", 3)];
    const shuffled = [ordered[2], ordered[0], ordered[1]];

    expect(deriveOrderState(shuffled)).toEqual(deriveOrderState(ordered));
    expect(reduceOf(shuffled)).toEqual(reduceOf(ordered));
  });

  it("keeps 'no log' and 'a log that says nothing' apart", () => {
    // The identity the reduce starts from is not the answer for an empty log: null says
    // there is no log, and a projection has to be able to tell those two apart.
    expect(deriveOrderState([])).toBeNull();
    expect(reduceOf([])).toEqual(EMPTY_ORDER_STATE);
    expect(EMPTY_ORDER_STATE.unknownKinds).toEqual([]);
  });
});

describe("the kind list is the switch's own", () => {
  it("names every arm in applyOrderEvent, and nothing it does not have", () => {
    // Scanned from the source rather than listed twice: an arm added without a line in
    // KNOWN_ORDER_EVENT_KINDS is a kind the property above would never drive.
    const file = fs
      .readFileSync(path.resolve(__dirname, "../../packages/utils/order-state.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    // Only the fold's own switch: headlineOf has a switch over headlines, and its labels
    // are states rather than event kinds.
    const fold = file.slice(
      file.indexOf("export const applyOrderEvent"),
      file.indexOf("export const deriveOrderState"),
    );
    const arms = [...fold.matchAll(/case\s+"([a-z_]+)":/g)].map((match) => match[1]);
    const unique = [...new Set(arms)].sort();

    expect(unique).toEqual([...KINDS].sort());
  });
});
