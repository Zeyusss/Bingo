import * as jwt from "jsonwebtoken";
import { NextFunction, Response } from "express";
import prisma from "../libs/prisma";

const ACCESS_TOKEN_COOKIE_NAMES = [
  "admin_access_token",
  "access_token",
  "seller_access_token",
] as const;

const isAuthenticated = async (req: any, res: Response, next: NextFunction) => {
  try {
    // Token version each verified token was issued with, by account id. Old
    // tokens carry none, which counts as 0. Only the sensitive-route check reads it.
    req.tokenVersions = {} as Record<string, number>;
    const secret = process.env.ACCESS_TOKEN_SECRET as string;
    const bearerToken = req.headers.authorization?.split(" ")[1];
    const candidates = [
      ...ACCESS_TOKEN_COOKIE_NAMES.map((name) => req.cookies[name]),
      bearerToken,
    ].filter((value): value is string => Boolean(value));

    let decoded: { id: string; role: "user" | "admin" | "seller" } | null = null;

    for (const token of candidates) {
      try {
        const payload = jwt.verify(token, secret) as {
          id: string;
          role: "user" | "admin" | "seller";
        };
        if (payload?.id && payload?.role) {
          decoded = payload;
          req.tokenVersions[payload.id] = Number((payload as any).tv ?? 0);
          break;
        }
      } catch {
        // Try next cookie (e.g. stale access_token vs valid admin_access_token)
      }
    }

    if (!decoded) {
      const hasAnyCookie = ACCESS_TOKEN_COOKIE_NAMES.some(
        (name) => req.cookies[name],
      );
      return res.status(401).json({
        message: hasAnyCookie
          ? "Unauthorized ! Token Invalid."
          : "Unauthorized ! Token Missing.",
      });
    }

    // A person can be logged in on several apps at once, and the apps share
    // the browser's cookies. The first valid token stays the primary identity;
    // the other roles' accounts load alongside so the role guards (isSeller,
    // isUser, isAdmin) can switch to the identity their route needs instead of
    // always acting as the first cookie in the list.
    const otherPayloads: { id: string; role: "user" | "admin" | "seller" }[] = [];
    for (const token of candidates) {
      try {
        const payload = jwt.verify(token, secret) as {
          id: string;
          role: "user" | "admin" | "seller";
        };
        if (
          payload?.id &&
          payload?.role &&
          !(payload.id === decoded.id && payload.role === decoded.role)
        ) {
          otherPayloads.push(payload);
          req.tokenVersions[payload.id] = Number((payload as any).tv ?? 0);
        }
      } catch {
        // invalid extra token, ignored
      }
    }

    let account;
    if (decoded.role === "user" || decoded.role === "admin") {
      account = await prisma.users.findUnique({
        where: { id: decoded.id },
        include: {
          avatar: {
            select: {
              id: true,
              url: true,
            },
          },
        },
      });
      req.user = account;
    } else if (decoded.role === "seller") {
      account = await prisma.sellers.findUnique({
        where: { id: decoded.id },
        include: {
          shop: {
            include: {
              avatar: {
                select: {
                  id: true,
                  url: true,
                },
              },
            },
          },
        },
      });
      req.seller = account;
    }

    if (!account) {
      return res
        .status(401)
        .json({ message: "Forbidden ! User/Seller not found." });
    }

    // An admin token only counts while the account is still an admin (a demoted admin loses access at once).
    if (decoded.role === "admin" && (account as any).role !== "admin") {
      return res.status(403).json({ message: "Forbidden" });
    }

    if (account.isBlocked) {
      return res.status(403).json({ message: "Forbidden" });
    }

    if (account.isDeleted) {
      return res
        .status(401)
        .json({ message: "Account has been suspended or deleted." });
    }

    if (account.deletedAt && new Date() > new Date(account.deletedAt)) {
      return res.status(401).json({
        message:
          "Account deletion date has passed. Your account is no longer accessible.",
      });
    }

    for (const payload of otherPayloads) {
      const other =
        payload.role === "seller"
          ? await prisma.sellers.findUnique({
              where: { id: payload.id },
              include: {
                shop: {
                  include: { avatar: { select: { id: true, url: true } } },
                },
              },
            })
          : await prisma.users.findUnique({
              where: { id: payload.id },
              include: { avatar: { select: { id: true, url: true } } },
            });
      // An account that is gone, blocked, deleted or demoted does not get an identity.
      if (!other || other.isBlocked || other.isDeleted) continue;
      if (other.deletedAt && new Date() > new Date(other.deletedAt)) continue;
      if (payload.role === "admin" && (other as any).role !== "admin") continue;
      if (payload.role === "seller") req.seller = req.seller ?? other;
      else if (payload.role === "admin") req.admin = other;
      else req.user = req.user ?? other;
    }

    req.role = decoded.role;
    return next();
  } catch {
    return res.status(401).json({ message: "Unauthorized ! Token Invalid." });
  }
};

export default isAuthenticated;
