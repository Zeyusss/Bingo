import { Response } from "express";
import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import { BEACON_ACTIONS } from "@packages/utils/beacon-actions";
import prisma from "@packages/libs/prisma";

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
// Row 878. The list itself lives in packages/utils/beacon-actions.ts, because the
// kafka consumer has to agree with it: it accepts what this endpoint accepts and
// records something for each of them, or says in writing that it records nothing.
// Two literals here and there is how update_cart_quantity came to be accepted at the
// door and dropped in silence. `purchase` is still not one of them, for the reason
// above.
export const ALLOWED_ACTIONS = new Set<string>(BEACON_ACTIONS);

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

// Row 886. An event that never reaches the topic is the same loss rows 575, 679 and
// 878 are about, one hop earlier in the pipeline, and it left no trace at all: this
// handler answered 200 and said nothing on either path, and the kafkajs client is
// built with logLevel NOTHING (packages/libs/kafka/index.ts), so nothing underneath
// said anything either.
//
// The page must never break, so both paths still answer 200. What changes is that both
// now say what was lost, and a lost-event line is only worth having if it says which
// shop lost what - so it carries the action and the shop or product the event was
// about.
const eventCoordinates = (event: Record<string, string>) =>
  [
    `action=${event.action}`,
    event.shopId ? `shop=${event.shopId}` : null,
    event.productId ? `product=${event.productId}` : null,
  ]
    .filter(Boolean)
    .join(" ");

// The disabled path discards every event, so it says so once per process: a line per
// event would bury the first one under the same sentence. The event it noticed is
// named in it, so the line still answers "which shop lost what".
let saidKafkaDisabled = false;
const noteKafkaDisabled = (event: Record<string, string>) => {
  if (saidKafkaDisabled) return;
  saidKafkaDisabled = true;
  console.warn(
    `[product-service] analytics events are being discarded: Kafka is disabled for this deployment (KAFKA_ENABLED=false, or no KAFKA_API_KEY), so no storefront event is being recorded. The first one discarded was ${eventCoordinates(event)}.`,
  );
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
  for (const field of ["productId", "device", "country", "city"]) {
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

  // The shop is not the client's to name. When the event is about a product the
  // shop is that product's own, read here, and a shopId in the body is ignored -
  // otherwise a signed-in buyer could attribute their views, carts and wishlists
  // to a shop they never opened, and the seller's dashboard and the
  // recommendation service would learn from it (row 528: the same class as 138,
  // a subject a client can claim instead of an action).
  if (event.productId) {
    let product: { shopId: string | null } | null | undefined;
    try {
      product = await prisma.products.findUnique({
        where: { id: event.productId },
        select: { shopId: true },
      });
    } catch {
      // The read itself failed - a malformed id, or the store being unreachable.
      // That is not evidence the product does not exist, and a beacon is
      // fire-and-forget: the event is still recorded, just with no shop.
      product = undefined;
    }
    if (product === null) {
      return res.status(400).json({
        status: "error",
        message: "That product does not exist, so the event was not recorded.",
        code: "unknown_product",
      });
    }
    // undefined means "could not tell", null means "no such product".
    const shopId = product?.shopId ?? null;
    if (shopId) event.shopId = shopId;
  } else if (body.action === "shop_visit") {
    // A shop_visit names a shop and carries no product, so there is nothing here
    // to check the name against; the field is still accepted and still validated.
    // It is accepted for this action only: the consumer files an event under
    // whatever shop it carries, so any other action naming a shop would move
    // that shop's lastVisitedAt, country, city and device counts just as well.
    // shop_visit is therefore the only action that may name a shop: a new
    // shop-scoped action that sends shopId without a productId loses it here,
    // silently, and needs its own branch above.
    const shopId = body.shopId;
    if (shopId !== undefined && shopId !== null) {
      if (typeof shopId !== "string" || shopId.length > MAX_FIELD_LENGTH) {
        return res.status(400).json({
          status: "error",
          message: `"shopId" must be a string of at most ${MAX_FIELD_LENGTH} characters.`,
          code: "invalid_field",
        });
      }
      event.shopId = shopId;
    }
  }

  if (!kafkaEnabled) {
    noteKafkaDisabled(event);
    return res.status(200).json({ status: "ok" });
  }
  try {
    await ensureConnected();
    await producer.send({
      topic: "users-events",
      messages: [{ value: JSON.stringify(event) }],
    });
    return res.status(200).json({ status: "ok" });
  } catch (error) {
    // Analytics must never break the page. A dropped event is still a loss, and this
    // is the only place that can say so.
    console.warn(
      "[product-service] the %s event was not published to users-events and is lost:",
      eventCoordinates(event),
      error,
    );
    return res.status(200).json({ status: "ok" });
  }
};
