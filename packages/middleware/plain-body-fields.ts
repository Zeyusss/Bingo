import { NextFunction, Request, Response } from "express";

// Account fields are plain text. An object or array in one of them (for example {"$ne": null})
// is never a real request, so refuse it here instead of letting it reach the database layer.
const TEXT_FIELDS = ["email", "password", "newPassword", "currentPassword", "confirmPassword", "name", "country"];
const TEXT_OR_NUMBER_FIELDS = ["otp", "phone", "phone_number"];
const MAX_TEXT = 200;

export const plainBodyFields = (req: Request, res: Response, next: NextFunction) => {
  const body = req.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const key of TEXT_FIELDS) {
      const v = body[key];
      if (v !== undefined && v !== null && (typeof v !== "string" || v.length > MAX_TEXT)) {
        res.status(400).json({ status: "error", message: `Invalid ${key}.` });
        return;
      }
    }
    for (const key of TEXT_OR_NUMBER_FIELDS) {
      const v = body[key];
      if (v !== undefined && v !== null && ((typeof v !== "string" && typeof v !== "number") || String(v).length > MAX_TEXT)) {
        res.status(400).json({ status: "error", message: `Invalid ${key}.` });
        return;
      }
    }
  }
  next();
};
