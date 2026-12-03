import { NextRequest, NextResponse } from 'next/server';
import { sendKafkaEvent } from '../../../actions/track-user';

// Actions the storefront actually sends.
const ALLOWED_ACTIONS = new Set([
  'add_to_cart',
  'remove_from_cart',
  'update_cart_quantity',
  'add_to_wishlist',
  'remove_from_wishlist',
  'product_view',
  'shop_visit',
  'purchase',
  'cart',
  'wishlist',
  'liked',
  'chat',
]);

const MAX_BODY_BYTES = 4 * 1024;
const MAX_FIELD_LENGTH = 200;
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 120; // per client address
const MAX_TRACKED_CLIENTS = 5000;

const hits = new Map<string, { count: number; resetAt: number }>();

const clientKey = (req: NextRequest): string => {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim() || 'unknown';
  return req.headers.get('x-real-ip') || 'unknown';
};

// Small in-memory limiter: enough to stop one client flooding the event topic.
const isLimited = (key: string): boolean => {
  const now = Date.now();
  if (hits.size > MAX_TRACKED_CLIENTS) {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (hits.size > MAX_TRACKED_CLIENTS) hits.clear();
  }
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW;
};

const optionalText = (value: unknown): string | undefined | null => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) return null;
  return value;
};

export async function POST(req: NextRequest) {
  if (isLimited(clientKey(req))) {
    return NextResponse.json({ status: 'error' }, { status: 429 });
  }

  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) {
      return NextResponse.json({ status: 'error' }, { status: 413 });
    }
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ status: 'error' }, { status: 400 });
    }
    if (typeof body.action !== 'string' || !ALLOWED_ACTIONS.has(body.action)) {
      return NextResponse.json({ status: 'error' }, { status: 400 });
    }

    // Only known fields are forwarded, each a short string.
    const eventData: Record<string, string> = { action: body.action };
    for (const field of ['userId', 'productId', 'shopId', 'device', 'country', 'city']) {
      const value = optionalText(body[field]);
      if (value === null) {
        return NextResponse.json({ status: 'error' }, { status: 400 });
      }
      if (value !== undefined) eventData[field] = value;
    }

    await sendKafkaEvent(eventData as any);
    return NextResponse.json({ status: 'ok' });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ status: 'error' }, { status: 400 });
    }
    console.error('Error in analytics API');
    return NextResponse.json({ status: 'error' }, { status: 500 });
  }
}
