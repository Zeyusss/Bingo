import { NextResponse } from "next/server";
import { sendEmail } from "@packages/mail";

// The contact form used to send its mail from the browser with the mail
// provider's public key, service id and both template ids sitting in client
// code. Anyone who opened the page could read them and send mail through that
// account, and the form could be driven from a script with no server in the
// way. The keys are gone from the bundle: the page posts here and the server
// sends, with the same credentials the rest of the product already uses.

const INBOX = process.env.CONTACT_INBOX_EMAIL || "dght839@gmail.com";

const INQUIRY_TYPES = new Set(["general", "order", "product", "seller", "technical", "other"]);
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 5;

// Per-instance, in memory. It stops a script from turning the form into a mail
// relay; it is not a security boundary, and a restart forgets it.
const recent = new Map<string, number[]>();

const rateLimited = (ip: string, now: number): boolean => {
  const stamps = (recent.get(ip) ?? []).filter((at) => now - at < WINDOW_MS);
  if (stamps.length >= MAX_PER_WINDOW) {
    recent.set(ip, stamps);
    return true;
  }
  stamps.push(now);
  recent.set(ip, stamps);
  if (recent.size > 5000) {
    for (const [key, times] of recent) {
      if (times.every((at) => now - at >= WINDOW_MS)) recent.delete(key);
    }
  }
  return false;
};

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

export async function POST(request: Request) {
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown";

  if (rateLimited(ip, Date.now())) {
    return NextResponse.json(
      { error: "Too many messages from this connection. Try again in a few minutes." },
      { status: 429 },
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
