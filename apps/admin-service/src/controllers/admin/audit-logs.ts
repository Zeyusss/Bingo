import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";

const clean = (value: unknown, max = 100) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

// The audit trail, newest first. Filters: actorId, targetType, targetId, action, actorType.
export const getAuditLogs = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 25));
    const actorType = clean(req.query.actorType);
    const where: Record<string, any> = {};
    if (actorType === "admin" || actorType === "seller") where.actorType = actorType;
    for (const key of ["actorId", "targetType", "targetId", "action"] as const) {
      const value = clean(req.query[key]);
      if (value) where[key] = value;
    }
    const [logs, total] = await Promise.all([
      prisma.audit_logs.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.audit_logs.count({ where }),
    ]);
    return res.status(200).json({
      success: true,
      logs,
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    return next(error);
  }
};
