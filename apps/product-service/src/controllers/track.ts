import { Response } from "express";
import { kafka, kafkaEnabled } from "@packages/libs/kafka";

// Actions the storefront sends.
//
// `purchase` is deliberately not one of them. A purchase is not something a
// browser can attest: this endpoint only knows the request carried a signed-in
// session, so any buyer could post `{ action: "purchase", productId }` for any
// product and move that product's purchases counter, which the seller's
// dashboard reads and the recommendation service weighs highest. The order
// service records a purchase when an order completes, from the order it just
// committed (`shared.ts`, after the claim transaction), so nothing is lost by
// refusing it here - and accepting it counted the same sale twice.
const ALLOWED_ACTIONS = new Set([
  "add_to_cart",
  "remove_from_cart",
  "update_cart_quantity",
  "add_to_wishlist",
  "remove_from_wishlist",
  "product_view",
  "shop_visit",
  "cart",
  "wishlist",
  "liked",
  "chat",
]);

const MAX_FIELD_LENGTH = 200;
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 120;
const hits = new Map<string, { count: number; resetAt: number }>();

const isLimited = (key: string): boolean => {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (hits.size > 5000) hits.clear();
  }
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW;
};

// One long-lived producer: connecting for every event is slow.
const producer = kafka.producer();
let connecting: Promise<void> | null = null;
const ensureConnected = () => {
  if (!connecting) {
    connecting = producer.connect().catch((error) => {
      connecting = null;
      throw error;
    });
  }
  return connecting;
};

/**
 * Records a storefront event for the logged-in user. The user id always comes
 * from the verified session, never from the request body, so nobody can add
 * events to another user's history.
 */
export const trackEvent = async (req: any, res: Response) => {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({
      status: "error",
      message: "Sign in to record storefront events.",
      code: "unauthenticated",
    });
  }
  if (isLimited(String(userId))) {
    // The window is a fixed minute, so a minute is what the client should wait.
    res.setHeader("Retry-After", String(Math.ceil(WINDOW_MS / 1000)));
    return res.status(429).json({
      status: "error",
      message: "Too many events from this session. Please slow down.",
      code: "rate_limited",
    });
  }

  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({
      status: "error",
      message: "The event body must be an object.",
      code: "invalid_body",
    });
  }
  if (typeof body.action !== "string" || !ALLOWED_ACTIONS.has(body.action)) {
    return res.status(400).json({
      status: "error",
      message: "That is not an event this endpoint records.",
      code: "invalid_action",
    });
  }

  const event: Record<string, string> = { action: body.action, userId: String(userId) };
  for (const field of ["productId", "shopId", "device", "country", "city"]) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.length > MAX_FIELD_LENGTH) {
      return res.status(400).json({
        status: "error",
        message: `"${field}" must be a string of at most ${MAX_FIELD_LENGTH} characters.`,
        code: "invalid_field",
      });
    }
    event[field] = value;
  }

  if (!kafkaEnabled) return res.status(200).json({ status: "ok" });
  try {
    await ensureConnected();
    await producer.send({
      topic: "users-events",
      messages: [{ value: JSON.stringify(event) }],
    });
    return res.status(200).json({ status: "ok" });
  } catch {
    // Analytics must never break the page.
    return res.status(200).json({ status: "ok" });
  }
};
