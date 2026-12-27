// The comparator's types, so a spec can import the CommonJS module under the specs' tsconfig.
export type IndexShape = {
  name?: string;
  key?: Record<string, number>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: unknown;
};

/** The open-case guard: one order holds one open case. */
export declare const OPEN_CASE_INDEX: IndexShape & { name: string; key: Record<string, number> };
/** One account per address, as the product compares addresses: unique and sparse. */
export declare const EMAIL_NORMALISED_INDEX: IndexShape & { name: string; key: Record<string, number> };
/** The rail's reference index name: what the create script sends and the boot check looks for. */
export declare const WITHDRAWAL_REFERENCE_INDEX_NAME: string;
export declare const sameIndex: (
  stored: IndexShape | null | undefined,
  expected: IndexShape | null | undefined,
) => boolean;
export declare const definitionMismatchMessage: (
  collection: string,
  expected: { name: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown },
  stored: { name?: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown } | null | undefined,
) => string;
export declare const decideExistingIndex: (
  stored: { name?: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown } | null | undefined,
  expected: { name: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown },
  collection: string,
) => { action: "create" | "done" | "refuse"; code: 0 | 1 | null; message: string };
