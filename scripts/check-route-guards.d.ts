// The shapes `check-route-guards.js` returns, written from the module.
//
// Every field below is read off the object literal or the `return` that produces it, not off a
// caller: four specs read this file, and a declaration guessed from their usage would make them
// type-check against something the module never returns.
//
// Three shapes recur.
//   - A `RouteRef` is what a finding points at: a file, a line, a method and a path. Findings about
//     a register entry carry one of these rather than a whole route, because there is no route.
//   - A `Route` is one registration the reader found: the middleware chain as written, the guard
//     names that chain resolves to, and the handler.
//   - A `Finding` is one thing the check reports: a rule and a message. `RouteFinding` is the same
//     with the route it is about. Not every rule is about a route - the limiter-bound rules report
//     on a register entry - which is why the two are separate types rather than one optional field.

export interface RouteRef {
  file: string;
  line: number;
  method: string;
  path: string;
}

export interface Route extends RouteRef {
  /** Guard names the route's own chain resolves to, plus those its router registered above it. */
  guards: string[];
  middleware: string[];
  /** Middleware that is neither a guard nor one of the names the reader knows are not guards. */
  otherMiddleware: string[];
  handler: string;
  /** True when every guard came from a `router.use` above the route rather than its own chain. */
  viaRouterUse?: boolean;
  /** Set on the routes an app registers on itself rather than through a router. */
  appLevel?: boolean;
}

export interface Finding {
  rule: string;
  message: string;
}

export interface RouteFinding extends Finding {
  route: RouteRef;
}

/** One entry of `ALLOWED`: a write that carries no identity guard, and the basis it claims. */
export interface AllowEntry {
  method: string;
  path: string;
  basis: string;
  reason: string;
  guard?: string;
}

/** One entry of `LIMITER_BASELINE`: a route exempt because the edge limits its mount. */
export interface LimiterEntry {
  method: string;
  path: string;
  basis: string;
  reason: string;
}

/** One entry of `UNAUDITED_SELLER_WRITES`, with the handler that proves its basis when it needs one. */
export interface AuditEntry {
  method: string;
  path: string;
  basis: string;
  reason: string;
  proof?: { file: string; handler: string };
}

export interface LimiterGroup {
  name: string;
  backstop: string;
  buckets: string;
  firstSegment: boolean;
}

/** One entry of `LIMITER_STANDALONE`: a limiter and why it is on its own. */
export interface NamedReason {
  name: string;
  reason: string;
}

/**
 * One entry of `LIMITER_BEFORE_GUARD`, which is two shapes: a limiter that runs before every
 * guard on the routes that carry it, named as a limiter, or one registered on specific routes and
 * named by the route. The spec reads whichever of the two it is.
 *
 * `position` is read by the check itself (`entry.position ?? "before-guard"` at :2957, and
 * `entry.position === "before-role"` at :2993) and today one entry sets it.
 */
export type BeforeGuardEntry =
  | { name: string; reason: string; position?: "before-guard" | "before-role" }
  | { method: string; path: string; reason: string; position?: "before-guard" | "before-role" };

/** One entry of `LIMITER_WRAPPER_BUCKETS`: a bucket a wrapper applies inside itself. */
export interface WrapperBucket {
  group: string;
  bucket: string;
  mount: string;
  wrapper: string;
  applied: string;
  reason: string;
}

/** One limiter the gateway mounts: the path prefix, the limiter's name, and the service it proxies to. */
export interface EdgeMount {
  prefix: string;
  limiter: string;
  service: string | null;
}

/** A limiter's default, as `limitFromEnv(NAME, max)` declares it and the window its call implies. */
export interface Maxima {
  max: number;
  window: string | null;
}

export interface MountArguments {
  prefix: string;
  args: string[];
}

/** A router-level `use` the reader found: the guards it applies to the routes below it. */
export interface BaseUse {
  base: true;
  guards: string[];
  middleware: string[];
  file: string;
  line: number;
}

/** One entry of `AUDIT_BASES`: what a basis proves, and therefore what it lets an entry claim. */
export interface AuditBasis {
  guard?: string;
  pathPrefix?: string;
  methods?: string[];
  proof?: boolean;
}

/** One entry of `MOUNT_RULES`: the guards a mount prefix has to carry. */
export interface PrefixRule {
  prefix: string;
  guards: string[];
  why: string;
}

/** One entry of `PATH_RULES`: the guards a path shape has to carry. */
export interface PathRule {
  test: RegExp;
  methods?: string[];
  guards: string[];
  why: string;
}

export const ROOT: string;
export const MOUNT: Record<string, string>;
export const ALLOWED: AllowEntry[];
export const BASIS_WAIVERS: Record<string, string[]>;
export const CSRF_SCOPED_FILES: string[];
export const CSRF_NO_COOKIE_WRITES: Map<string, string>;
export const UNAUDITED_SELLER_WRITES: AuditEntry[];
export const LIMITER_BASELINE: LimiterEntry[];
export const LIMITER_GROUPS: LimiterGroup[];
export const LIMITER_STANDALONE: NamedReason[];
export const LIMITER_BEFORE_GUARD: BeforeGuardEntry[];
export const LIMITER_WRAPPER_BUCKETS: WrapperBucket[];
export const AUDIT_BASES: Record<string, AuditBasis>;
export const APP_LEVEL: Array<{ file: string; prefix: string }>;
export const MOUNT_RULES: PrefixRule[];
export const PATH_RULES: PathRule[];

export function checkRouteGuards(
  root?: string,
  allowed?: AllowEntry[],
  limiterBaseline?: LimiterEntry[],
  edgeMounts?: EdgeMount[],
  auditRegister?: AuditEntry[],
  beforeGuard?: BeforeGuardEntry[],
): { routes: Route[]; violations: RouteFinding[] };

export function checkNotFoundHandlers(root?: string): Array<{ file: string; message: string }>;

export function collectRoutes(root?: string): {
  routes: Route[];
  violations: RouteFinding[];
  bases: BaseUse[];
};

export function csrfBindingProblems(root?: string, files?: string[]): RouteFinding[];
export function unscopedWrites(
  routes: Route[],
  scoped?: string[],
  exempt?: Map<string, string>,
): RouteFinding[];
export function deadCsrfExemptions(
  routes: Route[],
  exempt?: Map<string, string>,
): RouteFinding[];
export function entryProblems(entry: AllowEntry, root?: string): string[];
export function auditExemptionProblems(entry: AuditEntry, root?: string): string[];
/** Reads only the middleware chain, so a partial route literal is enough. */
export function carriesLimiter(route: { middleware?: string[] }, bound?: Set<string> | null): boolean;
/** Reads only the middleware chain, so a partial route literal is enough. */
export function carriesAudit(route: { middleware?: string[] }): boolean;
export function gatewayLimiterMounts(root?: string): EdgeMount[];
export function gatewayMountArguments(root?: string): MountArguments[];
export function limiterBucketProblems(root?: string): RouteFinding[];
export function baselineBoundProblems(
  entry: LimiterEntry,
  mounts?: EdgeMount[],
  root?: string,
  handlerSource?: string,
): Finding[];
export function limiterProblems(
  entry: LimiterEntry,
  mounts?: EdgeMount[],
  owningService?: string | null,
  root?: string,
  route?: Route | null,
): Finding[];
export function limiterMaxima(root?: string): Map<string, Maxima>;
export function boundMaximaOf(limiter: string, maxima: Map<string, Maxima>, root?: string): Maxima[];
export function limiterBindings(root: string, file: string): Set<string>;
/** Reads only the file and handler off the route it is given. */
export function handlerSourceOf(route: { file: string; handler: string } | null, root?: string): string;
export function wrapperBody(src: string, name: string): string | null;
export function bucketNames(src: string, objectName: string): string[] | null;
export function stripForFile(rel: string, src: string): string;
export function readStripped(root: string, rel: string): string | null;
export function writesBehindHandler(
  root: string,
  fromRel: string,
  handler: string,
): { error?: string; write?: string };
