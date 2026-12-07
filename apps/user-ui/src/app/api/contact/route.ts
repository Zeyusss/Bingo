import { NextResponse } from "next/server";
import { sendEmail } from "@packages/mail";
import { ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import { forwardedClientAddress, parseTrustProxy } from "@packages/utils/trust-proxy";

// The contact form used to send its mail from the browser with the mail
// provider's public key, service id and both template ids sitting in client
// code. Anyone who opened the page could read them and send mail through that
// account, and the form could be driven from a script with no server in the
// way. The keys are gone from the bundle: the page posts here and the server
// sends, with the same credentials the rest of the product already uses.

// The inbox this form relays into is configuration, not a default. It used to
// fall back to a personal address, so an unset variable in any deployment
// quietly delivered every visitor's message into one person's inbox - and a
// default that works is exactly how that survives unnoticed. Unset now stops
// the route: the form says it is not accepting messages, and nothing is sent
// anywhere.
const INBOX = (process.env.CONTACT_INBOX_EMAIL ?? "").trim();

// Logged once per process, on the first refusal, so an operator reading the logs
// of a deployment that forgot the variable has a line naming it. Once, not on
// every request: a form that refuses every visitor would otherwise write a line
// per visitor, and the trace would be buried in itself.
let warnedMissingInbox = false;

const INQUIRY_TYPES = new Set(["general", "order", "product", "seller", "technical", "other"]);

// Row 124. What sat here was a Map in this module, and it failed in both of the
// ways a limiter fails quietly. It counted per process, so N replicas allowed N
// times the limit and a restart forgot everything. And it keyed on the first
// x-forwarded-for entry, which is a header the caller writes: rotate it and the
// limiter never sees the same client twice. What sits behind the route is a mail
// relay into the owner's own inbox, so the harm is not a slow form - it is
// unbounded mail, and the sending reputation of the domain that sends it.
//
// The counter is the one the rest of this repo counts in: the same
// RedisRateLimitStore the gateway, auth, order, product, blog, admin and
// recommendation limiters use, under the same `ratelimit:<prefix>:<key>` keys.
// So the contact bucket is shared by every replica, expires the same way, and is
// repaired the same way when a key loses its TTL. It is driven directly rather
// than through express-rate-limit because this is a route handler with no
// Express req/res to give a middleware.
const WINDOW_MS = 10 * 60 * 1000;
// Per client address, when one can be established at all.
const MAX_PER_ADDRESS = 5;
// And one ceiling for the relay itself, whatever the caller sends. A per-address
// bucket cannot bound a caller with many addresses, and this is the number that
// bounds the mail: twenty in ten minutes is far past what a contact form gets
// from people, and it is a hard cap on what a flood can put in the inbox or
// spend the domain's sending reputation on.
const MAX_PER_WINDOW = 20;
const STORE = new RedisRateLimitStore("contact-form");
STORE.init({ windowMs: WINDOW_MS });

// The same TRUST_PROXY ladder every service reads (packages/utils/trust-proxy.ts),
// so one variable describes the whole deployment's proxy chain. A route handler
// has no connecting socket, so only a hop count can be honoured here: with
// TRUST_PROXY=1 the address the proxy appended is the rightmost x-forwarded-for
// entry, and whatever the client wrote to the left of it is not read. Left unset
// - the default, and the only safe default - no address is established and the
// shared ceiling above is the whole limit. "true" is refused by the ladder.
const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);

/**
 * The floor: what this route did before the fix, kept as the answer for the case
 * the shared store cannot answer at all.
 *
 * A Redis outage must leave this form exactly as safe as it was before the fix,
 * not less. The harm behind the limiter is a mail relay into the owner's inbox,
 * so "no limit while Redis is down" would be the fix making the outage case
 * worse than the thing it replaced. This is not a second limiter: it is the old
 * one, per process, used only when the store says it could not count.
 */
const local = new Map<string, number[]>();

const localRefusal = (key: string, max: number): number | null => {
  const now = Date.now();
  const stamps = (local.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
  if (stamps.length >= max) {
    local.set(key, stamps);
    return Math.max(1, Math.ceil((stamps[0] + WINDOW_MS - now) / 1000));
  }
  stamps.push(now);
  local.set(key, stamps);
  if (local.size > 5000) {
    for (const [entry, times] of local) {
      if (times.every((at) => now - at >= WINDOW_MS)) local.delete(entry);
    }
  }
  return null;
};

/**
 * Seconds the caller must wait, or null when the request may go on, or
 * "unavailable" when the shared store did not answer at all.
 *
 * RedisRateLimitStore answers a Redis failure with totalHits 0, which a
 * successful INCR never returns, so a 0 is the store saying it could not count.
 * This returns that as a sentinel rather than counting it here, because a check
 * that has already lost the deadline race must not also add a second local stamp
 * when its answer arrives late.
 */
const UNAVAILABLE = "unavailable" as const;

const sharedRefusal = async (key: string, max: number): Promise<number | null | typeof UNAVAILABLE> => {
  const { totalHits, resetTime } = await STORE.increment(key);
  if (totalHits === 0) return UNAVAILABLE;
  if (totalHits <= max) return null;
  // A store that does not report when the window ends leaves the whole window as
  // the answer, which is what the fixed-window store this repo uses always does
  // report; the fallback keeps a Retry-After on the response either way.
  const resetsAt = resetTime instanceof Date ? resetTime.getTime() : Date.now() + WINDOW_MS;
  return Math.max(1, Math.ceil((resetsAt - Date.now()) / 1000));
};

// How long each bucket waits for the shared store before counting in this process
// instead. The store's client waits ten seconds for a connection that is not
// coming (measured), and ten seconds of a contact form is a worse outage than the
// one being handled: before the fix this route never touched Redis, so a request
// during an outage was instant. A healthy INCR is milliseconds, so a bucket that
// has not answered in 750ms is not answering, and the worst case for a request
// (both buckets) stays at a second and a half.
const STORE_DEADLINE_MS = 750;

const refusalAfter = async (key: string, max: number): Promise<number | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof UNAVAILABLE>((resolve) => {
    timer = setTimeout(() => resolve(UNAVAILABLE), STORE_DEADLINE_MS);
  });
  try {
    const counted = await Promise.race([sharedRefusal(key, max), deadline]);
    return counted === UNAVAILABLE ? localRefusal(key, max) : counted;
  } finally {
    clearTimeout(timer);
  }
};

const tooMany = (retryAfter: number) =>
  NextResponse.json(
    {
      error:
        "Too many messages from this connection. Try again in a few minutes, or email us directly.",
    },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

export async function POST(request: Request) {
  // Before anything else: with no configured inbox there is nowhere to send to,
  // and a form that answers as if it sent is worse than one that refuses.
  if (!INBOX) {
    if (!warnedMissingInbox) {
      warnedMissingInbox = true;
      console.warn(
        "[contact] CONTACT_INBOX_EMAIL is not set: POST /api/contact is answering every request with 503 and sending nothing. Set it to the inbox the form should relay into.",
      );
    }
    return NextResponse.json(
      { error: "The contact form is not accepting messages right now. Please email us directly." },
      { status: 503 },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Could not read that request." }, { status: 400 });
  }

  const name = text(body.name, 100);
  const email = text(body.email, 200);
  const phone = text(body.phone, 40);
  const subject = text(body.subject, 200);
  const message = text(body.message, 4000);
  const inquiryType = text(body.inquiryType, 30) || "general";

  if (!name || !message) {
    return NextResponse.json({ error: "A name and a message are required." }, { status: 400 });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: "That email address does not look right." }, { status: 400 });
  }
  if (!INQUIRY_TYPES.has(inquiryType)) {
    return NextResponse.json({ error: "Unknown enquiry type." }, { status: 400 });
  }

  // The counters are spent by a request that is going to send, not by one that
  // was refused for being malformed: someone who mistypes their address and then
  // fixes it must not lose the allowance to a 400, and mail is what this bounds.
  //
  // The address bucket comes first, and a request refused there does not touch
  // the shared ceiling: one caller spending everyone's allowance on requests that
  // were never going to send is the other half of what row 124 was.
  const address = forwardedClientAddress(request.headers.get("x-forwarded-for"), TRUST_PROXY);
  if (address) {
    const wait = await refusalAfter(`address:${ipKeyGenerator(address, 56)}`, MAX_PER_ADDRESS);
    if (wait !== null) return tooMany(wait);
  }

  const wait = await refusalAfter("all", MAX_PER_WINDOW);
  if (wait !== null) return tooMany(wait);

  const sent = await sendEmail(INBOX, `Contact form: ${subject || inquiryType}`, "contact-message", {
    name,
    email,
    phone: phone || "not given",
    subject: subject || "not given",
    inquiryType,
    message,
  });

  if (!sent) {
    return NextResponse.json(
      { error: "We could not send that message. Please email us directly." },
      { status: 502 },
    );
  }

  return NextResponse.json({ ok: true });
}
