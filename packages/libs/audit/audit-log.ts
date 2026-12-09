import prisma from "@packages/libs/prisma";

export type AuditEntry = {
  // "system" is the service acting on its own behalf: a scheduled job that could
  // not record its own run has no admin and no seller behind it (row 402).
  actorType: "admin" | "seller" | "system";
  actorId?: string | null;
  shopId?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  targetLabel?: string | null;
  metadata?: Record<string, any> | null;
  requestId?: string | null;
};

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const NAME = /^[A-Za-z_]{1,40}$/;
// A field name a request body may carry: "address2" and "line-1" are ordinary
// keys, so digits and dashes belong here. No spaces, and the same 40-char cap:
// the point is that a key cannot be a paragraph.
const FIELD_KEY = /^[A-Za-z0-9_-]{1,40}$/;
// string values that are fixed vocabulary, never free text
const ENUM_KEYS = new Set(["newRole", "roleFrom", "roleTo", "reviewType", "decision", "status"]);
const NAME_LIST_KEYS = new Set(["fields", "changedFields"]);

/**
 * What an audit row may carry from a caller's metadata, so the collection is
 * safe to keep for good: booleans, numbers, ids, fixed-vocabulary words and
 * lists of field names. Free text (notes, titles, emails) is dropped; a dropped
 * key is listed in `droppedKeys` so a reader can see something was there.
 */
export const safeAuditMetadata = (metadata?: Record<string, any> | null) => {
  const out: Record<string, any> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === "boolean" || typeof value === "number") out[key] = value;
    else if (typeof value === "string" && OBJECT_ID.test(value)) out[key] = value;
    else if (typeof value === "string" && ENUM_KEYS.has(key) && NAME.test(value)) out[key] = value;
    else if (Array.isArray(value) && NAME_LIST_KEYS.has(key) && value.every((v) => typeof v === "string" && NAME.test(v)))
      out[key] = value.slice(0, 40);
    else dropped.push(key);
  }
  if (dropped.length > 0) out.droppedKeys = dropped;
  return out;
};

/**
 * The sink for a failed audit write, and the only place one belongs.
 *
 * It cannot throw, and that is the whole point. The first version was a bare
 * console.error inside the catch below, so a stderr that refused the write - an
 * EPIPE on a pipe whose reader had gone - threw out of writeAuditLog. The seller
 * routes call writeAuditLog from a `finish` listener with the promise discarded,
 * so that throw became an unhandled rejection, which in Node ends the process,
 * after the response had already said 200. An admin controller awaits the write
 * before responding, so the same throw turned into a 500 for an action that had
 * already happened.
 *
 * It stays local instead of going out through the log stream: the moment the
 * trail is failing is the moment another service may be failing too, and a
 * failure path that depends on the network is a failure path that can fail. If
 * stderr itself is gone there is nowhere left to report to, and the guard's job
 * is only that this stops there.
 */
export const reportAuditFailure = (label: string, action: string, error: unknown): void => {
  try {
    console.error(`${label} (${action}):`, error);
  } catch {
    // A sink that cannot be written to must not become the failure it reports.
  }
};

/**
 * Write one audit row.
 *
 * Best effort by default: the action it describes already happened, so a database hiccup
 * here is logged and swallowed, never turned into a 500. That swallow is the DEFAULT, and
 * it stays the default for every caller that does not ask otherwise.
 *
 * `throwOnFailure` asks for the opposite, and it is only valid when `db` is a transaction
 * client. The audit row then commits with the write it describes, and a failure has to
 * abort that write rather than leave it done and unrecorded - the reconciliation closes,
 * where a swallowed failure is a closed order with no independent record of who closed it
 * (row 1247). Passing it with the untransacted client is a hazard, not a stricter mode: the
 * write it describes has already committed, so the throw turns a completed action into a
 * 500, which is the exact failure the default exists to prevent.
 */
export const writeAuditLog = async (
  entry: AuditEntry,
  db: any = prisma,
  options: { throwOnFailure?: boolean } = {},
): Promise<void> => {
  try {
    await db.audit_logs.create({
      data: {
        actorType: entry.actorType,
        actorId: entry.actorId ?? null,
        shopId: entry.shopId ?? null,
        action: entry.action,
        targetType: entry.targetType,
        targetId: entry.targetId ?? null,
        targetLabel: entry.targetLabel ?? null,
        metadata: entry.metadata ?? undefined,
        requestId: entry.requestId ?? null,
      },
    });
  } catch (error) {
    reportAuditFailure("Failed to write audit log", entry.action, error);
    if (options.throwOnFailure) throw error;
  }
};

type RouteOptions = {
  // route param that holds the target id; else the id is read from the response
  idParam?: string;
  // where in the JSON response the target lives, e.g. "product" -> body.product.id
  bodyKey?: string;
  // field of that object used as the label
  labelField?: string;
};

/**
 * Route middleware for a seller mutation. Place it after the auth guards. When
 * the request ends with a 2xx it writes an audit row: who (seller and shop),
 * which action, which target, and the NAMES of the fields sent. It never stores
 * what was sent.
 */
export const auditRoute =
  (action: string, targetType: string, options: RouteOptions = {}, db: any = prisma) =>
  (req: any, res: any, next: any) => {
    let body: any;
    const originalJson = res.json.bind(res);
    res.json = (payload: any) => {
      body = payload;
      return originalJson(payload);
    };
    res.on("finish", () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      const obj = options.bodyKey ? body?.[options.bodyKey] : undefined;
      // Express 5 types a route param as string | string[] (an array only for a
      // wildcard route). Keep a string, and fall through to the other sources otherwise.
      const idFromParam = options.idParam ? req.params?.[options.idParam] : undefined;
      const targetId =
        (typeof idFromParam === "string" ? idFromParam : undefined) ??
        obj?.id ??
        (targetType === "shop" ? req.seller?.shop?.id : undefined) ??
        (targetType === "seller" ? req.seller?.id : undefined) ??
        null;
      const label = options.labelField ? obj?.[options.labelField] : undefined;
      // Field names, under the same rule safeAuditMetadata uses for its lists:
      // a JSON key is free text a caller writes, so a key that is not a plain
      // name (or is long enough to be a paragraph) is dropped rather than kept
      // in the audit collection for good.
      const sent =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? Object.keys(req.body).filter((key) => FIELD_KEY.test(key)).slice(0, 40)
          : [];
      // writeAuditLog is total - it reports its own failure and returns - so
      // there is deliberately no catch here. This runs inside a `finish`
      // listener, where nothing above it can catch, so if the write ever gains a
      // throw path it needs one added here before it does.
      void writeAuditLog(
        {
          actorType: "seller",
          actorId: req.seller?.id ?? null,
          shopId: req.seller?.shop?.id ?? null,
          action,
          targetType,
          targetId: targetId ? String(targetId) : null,
          targetLabel: typeof label === "string" ? label.slice(0, 200) : null,
          metadata: { fields: sent },
          requestId: req.requestId ?? null,
        },
        db,
      );
    });
    next();
  };
