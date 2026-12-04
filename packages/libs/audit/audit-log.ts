import prisma from "@packages/libs/prisma";

export type AuditEntry = {
  actorType: "admin" | "seller";
  actorId?: string | null;
  shopId?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  targetLabel?: string | null;
  metadata?: Record<string, any> | null;
  requestId?: string | null;
};

/**
 * Write one audit row. Best effort: the action it describes already happened,
 * so a database hiccup here is logged and swallowed, never turned into a 500.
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
      const targetId =
        (options.idParam ? req.params?.[options.idParam] : undefined) ??
        obj?.id ??
        (targetType === "shop" ? req.seller?.shop?.id : undefined) ??
        (targetType === "seller" ? req.seller?.id : undefined) ??
        null;
      const label = options.labelField ? obj?.[options.labelField] : undefined;
      const sent =
        req.body && typeof req.body === "object" && !Array.isArray(req.body)
          ? Object.keys(req.body).slice(0, 40)
          : [];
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
