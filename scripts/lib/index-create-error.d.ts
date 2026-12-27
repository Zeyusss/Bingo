// The classifier's types. The spec imports the module without a cast, so this declaration is what
// its call compiles against - and every result it holds is typed `IndexCreateFailure`, so a drifted
// return shape reds `tsc -p tests/tsconfig.specs.json` rather than passing into `toEqual`.
export type IndexCreateFailure =
  | { kind: "stale-index"; oldName: string | null }
  | { kind: "other"; oldName: null };

/** Which sentence a failed create owes: a stale index under another name, or anything else. */
export declare const classifyIndexCreateFailure: (message: unknown) => IndexCreateFailure;
