import prisma from "@packages/libs/prisma";
import { adminRecipient } from "@packages/libs/notify/admins";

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

export const AUDIT_WRITE_FAILED_TITLE = "An action was not recorded in the audit trail";

// One notice an hour, however many audit writes fail: a collection that refuses
// a row refuses every row, and the notice exists to get someone to look, not to
// enumerate the outage in an admin's inbox.
const AUDIT_FAILURE_NOTICE_WINDOW_MS = 60 * 60 * 1000;

const auditLogger = { error: (message: string) => console.error(message) };

/**
 * Say that an audit row was lost, somewhere a person can find it.
 *
 * A missing audit row is the one failure in this file that must not end in a
 * log line: the action it describes happened, so the only trace of who did it is
 * the row that was not written. The admin notification is the surface the rest
 * of the product uses for "someone has to look at this", and the notice carries
 * the action, the target id and the actor id - ids and fixed words only, never
 * the target label, which is free text.
 *
 * A database that is refusing audit rows may refuse the notice too. Then the
 * console line is what is left, exactly as before; this does not make the
 * failure louder, it stops it being silent when the rest of the database works.
 */
const reportAuditWriteFailure = async (
  entry: AuditEntry,
  error: unknown,
  db: any,
): Promise<void> => {
  const sentence = `The audit row for ${entry.action} on ${entry.targetType}${
    entry.targetId ? ` ${entry.targetId}` : ""
  } could not be written, so that action is missing from the audit trail. Actor: ${entry.actorType}${
    entry.actorId ? ` ${entry.actorId}` : ""
  }. The write failed with: ${String((error as any)?.message ?? error)}`;
  try {
    const admin = await adminRecipient(auditLogger, db);
    if (!admin) return;
    const alreadyTold = await db.notifications.findFirst({
      where: {
        receiverId: admin.id,
        title: AUDIT_WRITE_FAILED_TITLE,
        createdAt: { gte: new Date(Date.now() - AUDIT_FAILURE_NOTICE_WINDOW_MS) },
      },
      select: { id: true },
    });
    if (alreadyTold) return;
    await db.notifications.create({
      data: {
        title: AUDIT_WRITE_FAILED_TITLE,
        message: sentence,
        creatorId: admin.id,
        receiverId: admin.id,
        redirect_link: "/dashboard/loggers",
      },
    });
  } catch (noticeError) {
    console.error(
      `The audit trail failure for ${entry.action} could not be reported to an admin either: ${noticeError}`,
    );
  }
};

/**
 * Write one audit row. Best effort: the action it describes already happened,
 * so a database hiccup here is never turned into a 500 the admin retries. The
 * failure is not silent, though: it is reported to an admin (see
 * `reportAuditWriteFailure`) and kept on the console.
 */
export const writeAuditLog = async (entry: AuditEntry, db: any = prisma): Promise<void> => {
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
    console.error(`Failed to write audit log (${entry.action}):`, error);
    await reportAuditWriteFailure(entry, error, db);
  }
};

export type AuditWrite = (entry: AuditEntry, db?: any) => Promise<void>;

/**
 * An audit write made from `res.on("finish")` has no caller to catch it:
 * `writeAuditLog` reports its own failures, but a throw from outside its own try
 * - or a future edit that lets a rejection out - would surface as an unhandled
 * rejection, which takes the process down rather than a request. This is the
 * guard for that, and it reports the same way the write itself does.
 */
const writeWithoutCaller = (
  entry: AuditEntry,
  write: AuditWrite,
  db: any,
): Promise<void> =>
  Promise.resolve()
    .then(() => write(entry, db))
    .catch((error) => {
      console.error(`Failed to write audit log (${entry.action}):`, error);
    });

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
  (
    action: string,
    targetType: string,
    options: RouteOptions = {},
    db: any = prisma,
    // Injected so the guard below can be tested against a write that rejects;
    // every route uses the default.
    write: AuditWrite = writeAuditLog,
  ) =>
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
      void writeWithoutCaller(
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
        write,
        db,
      );
    });
    next();
  };
