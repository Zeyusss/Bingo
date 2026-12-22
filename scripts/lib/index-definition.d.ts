// The comparator's types, so a spec can import the CommonJS module under the specs' tsconfig.
export declare const sameIndex: (
  stored: { name?: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown } | null | undefined,
  expected: { key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown } | null | undefined,
) => boolean;
export declare const definitionMismatchMessage: (
  collection: string,
  expected: { name: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown },
  stored: { name?: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown } | null | undefined,
) => string;
export declare const decideExistingIndex: (
  stored: { name?: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown } | null | undefined,
  expected: { name: string; key?: Record<string, number>; unique?: boolean; partialFilterExpression?: unknown },
) => { action: "create" | "done" | "refuse"; code: 0 | 1 | null; message: string };
