// Types for scripts/lib/route-tree.js. The module is plain CommonJS so a Next config, a script and
// a spec can all require it; this file is what a TypeScript caller sees.
export interface RouteTree {
  /** Every page an app serves, as segment lists, in the order the walk found them. */
  pages: string[][];
  /** Every `route.*` handler, which answers a request but is not a page. */
  handlers: string[][];
  /** Directories the walk could not read, so a caller can fail closed instead of trusting the tree. */
  unreadable: string[];
}

export type Verdict =
  | "resolves"
  | "missing"
  | "not-a-page"
  | "leaves-the-app"
  | "relative"
  | "not-a-target";

export interface Resolution {
  verdict: Verdict;
  /** The path with the query and hash removed, empty when the target is not a path. */
  path: string;
  /** The query string as written, `""` when there is none, so a second check can judge its keys. */
  search: string;
  segments: string[];
}

/** Read one app's route tree from its `src/app` directory. */
export function routeTree(appDir: string): RouteTree;

/** What one destination is, relative to one app's tree. */
export function resolveTarget(tree: RouteTree, target: unknown): Resolution;
