# Deploy checklist

Run through this before each release. Nothing here is automated by CI.

## 1. Environment

Copy `.env.example` and fill every value that has no default. Required in production:

- `DATABASE_URL`, `REDIS_DATABASE_URL`
- `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `INTERNAL_SERVICE_TOKEN` (long random values, different from each other)
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `NEXT_PUBLIC_STRIPE_PUBLIC_KEY`
- `IMAGEKIT_*`, `SMTP_*`
- `KAFKA_API_KEY`, `KAFKA_API_SECRET` (and `KAFKA_BROKERS` if not the default)
- `CORS_ORIGINS`: the real UI origins, comma separated, each as scheme://host[:port] with no path, no trailing slash, no default port (`:443`, `:80`) and lower case. **Required in production for the gateway only** - it refuses to boot without it (the localhost default would break login for every user and leave the cross-site request check allowlisting nothing real). Every other service (auth, product, order, seller, blog, admin, chatting, logger) reads the same variable: unset, it keeps its localhost fallback; set, it is checked at boot and the service refuses to start on `*`, a non-URL, an entry that is not http or https, an entry with a wildcard host, or an entry with a path or a default port. A value with no usable entries (`" , ,"`) counts as unset. An empty allow list was never a usable state: the gateway passed it to `cors()`, which refuses every cross-origin read, and logger-service's admin socket skipped its Origin check when the list was empty, which left the log stream open to any site. logger-service reads the same list: it refuses a socket whose Origin header is set and not in the list, and refuses every socket when the list is empty, so set it there too or the admin log stream will not connect. Set it on all of them in production.
- `API_GATEWAY_URL`: where the three UIs proxy `/api/*` calls (default `http://localhost:8080`). Read when the Next config loads, so set it at build time for a production build.
- `COOKIE_SAME_SITE`: goes with `CORS_ORIGINS`. Leave it unset (SameSite=Lax) while the UIs and the API share one site. If the UIs and API are ever deployed on different sites (e.g. `shop.example.com` calling `api.example.com`), set `COOKIE_SAME_SITE=none` so the browser sends auth cookies cross-site; SameSite=None requires Secure, which production already turns on.
- `NEXT_PUBLIC_*` URLs for the apps (these are baked in at build time, so rebuild after changing them)

Optional:

- `TRUST_PROXY`: hop count, address list, or `false`. Default trusts private and loopback peers only. Set it to match your load balancer so rate limits see the real client address.
- `ENABLE_COD`: set `false` to turn cash on delivery off.
- `COOKIE_SECURE`: cookie Secure flag. Defaults to on in production, off in development. Only override for a plain-HTTP deploy (never do that for real users).

## 1a. Network exposure

Only the gateway may be reachable from the internet. The services behind it (auth, product, order, seller, blog, admin, chatting) must not be published: bind them to the private network and expose only the gateway.

The auth service already requires the shared `INTERNAL_SERVICE_TOKEN` on everything except `GET /`, `/health` and `/ready`, so a client that reaches it directly without the token gets a 403. That makes the token the only thing between the internet and the service, and it is not built for that job: it is shared by every service and every operator, and auth-service trusts `X-Forwarded-For` from one hop (`trust proxy 1`). Anyone holding the token can therefore send their own client address, spend other clients' rate-limit budget as their own, and skip the gateway's limiters altogether. The token is an internal seam, not an internet-facing gate.

## 2. Database

After pulling, run:

    npx prisma generate
    npx prisma db push

New indexes added (created automatically by the push, no data change): `orders.sessionId`, `participant.conversationId/userId/sellerId`, `Blog.status+isDeleted+createdAt`, `BlogComment.blogId+createdAt`, `shopReviws.shopsId`, `stock_reservations` (unique `sessionId+productId`, plus `sessionId+state` and `orderId`).

One new column arrives with the same push: `orders.sweepAttemptedAt`, a nullable date the abandoned-order sweep selects and orders on to rotate its page. It is additive, so the push writes no existing row. Do not skip this push: the sweep queries that column, and a database without it throws inside the scheduled job rather than on a page, so the abandoned-order cleanup stops and the site looks fine.

Three unique indexes fail to build if old data already breaks them. Run this step **before** `prisma db push` and fix any rows it returns first: a failed index leaves the push half applied.

1. Check for duplicate seller phone numbers. The unique index on `sellers.phone_number` fails if two sellers share one. Fix the duplicates first.
2. Check for duplicate orders per shop and session. Nothing in the code creates such a row today - the only `orders.create` always sets `sessionId` - so anything this finds is from an earlier version. Run:

       db.orders.aggregate([
         { $group: { _id: { sessionId: "$sessionId", shopId: "$shopId" }, n: { $sum: 1 } } },
         { $match: { n: { $gt: 1 } } },
       ])

   An empty result means the unique index on `orders (sessionId, shopId)` will build. If it returns groups, close the extra orders or backfill their `sessionId` before the push. The check matches the constraint: orders with no session collide per shop as well, because MongoDB treats a missing `sessionId` as null in a unique index.
3. Check for duplicate image rows per file. The unique index on `images.file_id` fails while one file is recorded twice. The script merges the safe groups and lists the rest; the order matters:

       node scripts/dedupe-image-file-ids.mjs              # dry run: counts, merge list, conflicts
       # resolve every CONFLICT line by hand (two shops, or two products, on one file):
       # decide which row keeps the file, then detach or delete the others.
       node scripts/dedupe-image-file-ids.mjs --apply      # merges the safe groups
       npx prisma db push                                  # now the index builds

   `--apply` writes every row it deletes to `dedupe-image-file-ids.<time>.json` with all its columns, so a merge can be undone by hand. It touches rows only, never an ImageKit file, and running it twice is safe. Do not run it against production before reading the dry run: a conflict is a file two owners both use, and the row it keeps decides whose picture stays.

## 2a. Backfill legacy defaults

Run this after any schema change that adds a required field with a default (and once for the current schema). A row written before the default existed has the field absent, and Prisma does not match an absent required field in a `where`, so those rows drop out of filters and counters. The script sets the default on rows where the field is absent or null, and leaves every row that already has a value alone:

    node scripts/backfill-legacy-defaults.mjs            # dry run, prints a count per collection
    node scripts/backfill-legacy-defaults.mjs --apply    # writes

Back up the database first. It covers `productReviews.hidden` and `shopReviws.hidden` (set to false, which makes legacy reviews public again) and `discount_codes.usedCount` (set to 0). Running it twice is safe. When a new required-with-default field is added, add its collection and field to the `targets` list in the script.

Image positions are the same kind of backfill, for the order images show in:

    node scripts/backfill-image-positions.mjs            # dry run, prints the products it would touch
    node scripts/backfill-image-positions.mjs --apply    # writes

A product image row with no `position` sorts before every numbered row (MongoDB
puts a missing field first), so it would show as the product's main image. New
rows get a position when the product is created or its images are edited; this
fills in the ones written before that. It keeps a seller's arranged order and
appends the unpositioned rows after it, and running it twice is safe.

## 2b. Old verification documents

Before this release, seller ID documents were uploaded as public files and the
row kept no file id, so they can never be deleted through the app. One script
clears them. Run the dry run first and read what it prints:

    node scripts/purge-public-verification-files.mjs

It lists every seller still holding a public document, with the seller id and
creation date. **If those are real sellers and not test accounts, stop** -
deleting costs them a re-upload, and the alternative (downloading and
re-uploading identity documents) is a decision for a person, not a script.
Otherwise:

    node scripts/purge-public-verification-files.mjs --apply

That deletes the files and clears the row's document fields, so the seller sees
"upload this again" and the admin review shows the document as missing rather
than a broken image.

**This is part of this deploy, not a later chore.** Until it runs, a legacy row
shows no link at all while the public copy is still live, so the screen looks
clean and the file is not. Run it after the schema step and before the release
is announced. Anything it could not delete is written to
purge-public-verification-files.misses.json with the seller id, document type
and URL; those rows are left untouched so the URL is not lost, and they need
deleting by hand.

## 2c. The first verification upload, by hand

Verification uploads now ask ImageKit to store the file private
(`isPrivateFile: true`) and refuse to record a document unless the upload
response confirms it. If ImageKit ever stops returning that field, every
verification upload is blocked: the log line reads "ImageKit did not report the
file as private", which is the integration failing, not the seller's file.

So in staging, before verification is open to real sellers, upload one ID
document from a test seller account and confirm the file is private - its plain
URL should answer 401 and the admin review should show it through a signed link
that expires in ten minutes. That is the only way to check the field; unit tests
and types cannot.

## 2d. Coupon usage counters

The order service recounts coupon usage itself now. A job in
`apps/order-service/src/jobs/order-lifecycle.job.ts` runs hourly
(`23 * * * *`), counts `coupon_redemptions` rows per coupon, and corrects any
`discount_codes.usedCount` that disagrees with that count. It logs every fix with
the coupon id, the stored value and the counted value, plus a one-line summary
each run. It never deletes a redemption row, a row whose coupon is gone is
reported and skipped, and it stops without writing when more coupons differ than
one run may rewrite. Nothing to do at deploy time.

To look at the state without waiting for the window, run the same code by hand.
Bundle it first: the repo's TypeScript 6 rejects the `ts-node --compiler-options`
override this used to use, so a bundled CJS file is the route that runs. Dry run
unless `--apply` is passed:

    npx esbuild apps/order-service/src/jobs/coupon-usage-reconcile.cli.ts \
      --bundle --platform=node --format=cjs --target=node20 \
      --external:@prisma/client \
      --outfile=node_modules/.cache/coupon-usage-reconcile.cjs
    DATABASE_URL='mongodb://...' node node_modules/.cache/coupon-usage-reconcile.cjs
    ... --apply                  # writes the corrected counters
    ... --apply --max-fixes 200  # raise the per-run ceiling for a backlog

`DATABASE_URL` has to be set in the environment: Prisma Client does not read
`.env` on its own, so the command fails without it. The bundle sits under
`node_modules/`, so it finds the generated client and never lands in the repo.

This is for looking, and for a deliberate repair after an incident. Do not edit
`usedCount` by hand: the next run puts it back to the counted rows anyway.

## 3. Build

Next.js 16 across all three apps. Build each:

    npx nx build user-ui
    npx nx build seller-ui
    npx nx build admin-ui

Run `npm ci` (not `npm install`) so the lockfile is respected.

## 4. Checks

The deploy environment itself:

    node scripts/check-deploy-env.js

It asserts `COOKIE_SAME_SITE`: the value reaches the cookie as-is, so `None` with a capital is accepted by the code and dropped by every browser, and when the value is `none` it asserts the deploy is Secure, because a browser rejects SameSite=None without it. The gateway asserts the same thing at boot and refuses to start on a bad value, so this is the early warning rather than the enforcement. `CORS_ORIGINS` is left to the gateway, which parses it strictly and refuses to start in production without it.

    npm run test:unit
    npx nx run-many -t lint build

The e2e and UI browser workflows run on pull requests that touch `tests/e2e/**` or `tests/ui/**`.

## 5. After release

- Admin dashboard: database, disk and Kafka status show real values.
- Place a cash-on-delivery order, then cancel it. Order status and `refundStatus` update once.
- Stripe webhook endpoint receives events (Stripe dashboard, recent deliveries).
