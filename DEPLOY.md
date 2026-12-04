# Deploy checklist

Run through this before each release. Nothing here is automated by CI.

## 1. Environment

Copy `.env.example` and fill every value that has no default. Required in production:

- `DATABASE_URL`, `REDIS_DATABASE_URL`
- `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `INTERNAL_SERVICE_TOKEN` (long random values, different from each other)
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `NEXT_PUBLIC_STRIPE_PUBLIC_KEY`
- `IMAGEKIT_*`, `SMTP_*`
- `KAFKA_API_KEY`, `KAFKA_API_SECRET` (and `KAFKA_BROKERS` if not the default)
- `CORS_ORIGINS`: the real UI origins, comma separated. **Required in production** - the gateway refuses to boot without it (the localhost default would break login for every user and leave the cross-site request check allowlisting nothing real).
- `COOKIE_SAME_SITE`: goes with `CORS_ORIGINS`. Leave it unset (SameSite=Lax) while the UIs and the API share one site. If the UIs and API are ever deployed on different sites (e.g. `shop.example.com` calling `api.example.com`), set `COOKIE_SAME_SITE=none` so the browser sends auth cookies cross-site; SameSite=None requires Secure, which production already turns on.
- `NEXT_PUBLIC_*` URLs for the apps (these are baked in at build time, so rebuild after changing them)

Optional:

- `TRUST_PROXY`: hop count, address list, or `false`. Default trusts private and loopback peers only. Set it to match your load balancer so rate limits see the real client address.
- `ENABLE_COD`: set `false` to turn cash on delivery off.
- `COOKIE_SECURE`: cookie Secure flag. Defaults to on in production, off in development. Only override for a plain-HTTP deploy (never do that for real users).

## 2. Database

After pulling, run:

    npx prisma generate
    npx prisma db push

New indexes added (created automatically by the push, no data change): `orders.sessionId`, `participant.conversationId/userId/sellerId`, `Blog.status+isDeleted+createdAt`, `BlogComment.blogId+createdAt`, `shopReviws.shopsId`, `stock_reservations` (unique `sessionId+productId`, plus `sessionId+state` and `orderId`).

Two unique indexes fail to build if old data already breaks them. Run this step **before** `prisma db push` and fix any rows it returns first: a failed index leaves the push half applied.

1. Check for duplicate seller phone numbers. The unique index on `sellers.phone_number` fails if two sellers share one. Fix the duplicates first.
2. Check for duplicate orders per shop and session. Nothing in the code creates such a row today - the only `orders.create` always sets `sessionId` - so anything this finds is from an earlier version. Run:

       db.orders.aggregate([
         { $group: { _id: { sessionId: "$sessionId", shopId: "$shopId" }, n: { $sum: 1 } } },
         { $match: { n: { $gt: 1 } } },
       ])

   An empty result means the unique index on `orders (sessionId, shopId)` will build. If it returns groups, close the extra orders or backfill their `sessionId` before the push. The check matches the constraint: orders with no session collide per shop as well, because MongoDB treats a missing `sessionId` as null in a unique index.

## 3. Build

Next.js 16 across all three apps. Build each:

    npx nx build user-ui
    npx nx build seller-ui
    npx nx build admin-ui

Run `npm ci` (not `npm install`) so the lockfile is respected.

## 4. Checks

    npm run test:unit
    npx nx run-many -t lint build

The e2e and UI browser workflows run on pull requests that touch `tests/e2e/**` or `tests/ui/**`.

## 5. After release

- Admin dashboard: database, disk and Kafka status show real values.
- Place a cash-on-delivery order, then cancel it. Order status and `refundStatus` update once.
- Stripe webhook endpoint receives events (Stripe dashboard, recent deliveries).
