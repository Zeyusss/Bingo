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
