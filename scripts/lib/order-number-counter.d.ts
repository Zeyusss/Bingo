// The raise decision's types, so a spec can import the CommonJS module under the specs' tsconfig
// (which compiles with `allowJs: false`, the same reason scripts/lib/index-definition.d.ts exists).

/** The server's own refusal document from a raw write reply: the fields a caller quotes. */
export type CounterWriteRefusal = {
  index?: number;
  code?: number;
  errmsg?: string;
  [key: string]: unknown;
};

/** What the raise left behind, and the counter value it was read at when there is one. */
export type CounterRaiseOutcome = {
  outcome: "raised" | "already-raised" | "not-landed";
  seq: number | null;
};

/** The first refusal on a raw update reply, or null when the server refused nothing. */
export declare const refusalOf: (reply: unknown) => CounterWriteRefusal | null;

/** Whether the raise landed, was another writer's move, or did not land at all. */
export declare const raiseOutcome: (input: {
  moved: number;
  highest: number;
  readBackSeq: unknown;
}) => CounterRaiseOutcome;

/** Whether a counter sits below the highest number already on an order. */
export declare const counterIsBehind: (seq: unknown, highest: number | null | undefined) => boolean;

/**
 * The line a deploy reads for the raise it decided: one sentence for a raise this run made and a
 * different one for a counter another writer had already moved, or null for an outcome with no line.
 */
export declare const raiseLine: (input: {
  outcome: CounterRaiseOutcome["outcome"];
  collection: string;
  id: string;
  before: number;
  landedAt: number;
  prefix: string;
}) => string | null;
