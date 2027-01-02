# Deploy checklist

Run through this before each release. Nothing here is automated by CI.

## Upgrading an existing deployment

Three settings have to be looked at when upgrading a deployment that predates the
CSRF token (rows 297 and 299), because each of them fails closed at boot:

- **`COOKIE_SAME_HOST=true` on a single-host production deploy.** The boot guard now
  refuses to start when `CORS_ORIGINS` names any origin and `COOKIE_DOMAIN` is unset,
  because that is what a split deployment looks like. Every existing deploy sets
  `CORS_ORIGINS`, so every existing single-host deploy needs `COOKIE_SAME_HOST=true`
  to say the UIs and the API are on one host. A split deploy sets `COOKIE_DOMAIN`
  instead (below). Without one of the two the service exits at startup with a message
  naming both variables.
- **`REFRESH_TOKEN_SECRET` on every service that checks the token.** The CSRF
  check verifies its token with an HMAC keyed from this value, so a service that
  mounts it refuses to start without the variable, naming it, rather than serving
  403s on every write it guards. Row 299 mounts the check on the services that
  read the auth cookies, one service per release (blog-service first, then seller,
  admin, order, product and chatting), so a deploy that gave the secret only to
  auth-service gets a startup failure the moment the first of those lands.
- **`COOKIE_DOMAIN` on a split deploy.** `shop.example.com` calling
  `api.example.com` is one site and does not need `COOKIE_SAME_SITE=none`, but it
  does need `COOKIE_DOMAIN=.example.com`, or the UI cannot read the CSRF cookie and
  every write fails while reads keep working.

Nothing else about the upgrade is manual: the token is issued by the server and the
UIs pick it up on their next read.

## 1. Environment

Copy `.env.example` and fill every value that has no default. Required in production:

- `DATABASE_URL`, `REDIS_DATABASE_URL`
- `ACCESS_TOKEN_SECRET`: signs access tokens. It is also where the admin second factor's sealing key is derived from when `ADMIN_TOTP_KEY` is unset (`packages/libs/auth/secret-box.ts`), so rotating it re-derives that key and the fingerprint row makes the next boot refuse until the rotation is accepted (`ADMIN_TOTP_KEY_ROTATED=accept`). Long and random.
- `REFRESH_TOKEN_SECRET`: long and random, and different from the access token secret.
- `INTERNAL_SERVICE_TOKEN`: the shared token every service presents to every other one. Long and random, different from the two above. auth-service requires it on everything except `GET /`, `/health` and `/ready`, so a service started without it answers 403 to its siblings; the gateway refuses to start when it is unset.
- `EMAIL_UNSUBSCRIBE_SECRET`: signs the one-click unsubscribe links in emails, which have to work without a login. Long and random, and deliberately not the internal service token: sharing it would mean rotating one silently invalidates every unsubscribe link already sent. `requireEnv` throws at boot when it is unset, and any service that sends mail calls it.
- `CONTACT_INBOX_EMAIL`: the address the user-ui contact form delivers to. **Required** - the route refuses with 503 and logs why when it is unset, because it used to fall back to a real personal address and mail every message there. Set it per environment; there is no default.
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `NEXT_PUBLIC_STRIPE_PUBLIC_KEY`
- The nine service addresses the gateway proxies: `AUTH_SERVICE_URL`, `PRODUCT_SERVICE_URL`, `SELLER_SERVICE_URL`, `ORDER_SERVICE_URL`, `ADMIN_SERVICE_URL`, `CHATTING_SERVICE_URL`, `LOGGER_SERVICE_URL`, `RECOMMENDATION_SERVICE_URL`, `BLOG_SERVICE_URL`. Each defaults to `http://localhost:<port>`, which is right on one host and wrong the moment a service is on another, and `.env.example` lists all nine commented out. `CHATTING_SERVICE_URL` and `LOGGER_SERVICE_URL` are the two the socket routes read (`/chatting` and `/logs`): a deploy that sets the other seven and leaves these two at their defaults gives the gateway a log viewer and a chat that connect to nothing on the host the services actually run on.
- `IMAGEKIT_*`, `SMTP_*`
- `KAFKA_API_KEY`, `KAFKA_API_SECRET` (and `KAFKA_BROKERS` if not the default). A deploy that sets neither `KAFKA_API_KEY` nor `KAFKA_ENABLED=false` fails `scripts/check-deploy-env.js` before it starts: chatting-service refuses to boot in that state rather than publish into a topic nothing reads.
- `CORS_ORIGINS`: the real UI origins, comma separated, each as scheme://host[:port] with no path, no trailing slash, no default port (`:443`, `:80`) and lower case. **Required in production for the gateway only** - it refuses to boot without it (the localhost default would break login for every user and leave the cross-site request check allowlisting nothing real). Every other service (auth, product, order, seller, blog, admin, chatting, logger, recommendation) reads the same variable: unset, it keeps its localhost fallback; set, it is checked at boot and the service refuses to start on `*`, a non-URL, an entry that is not http or https, an entry with a wildcard host, or an entry with a path or a default port. A value with no usable entries (`" , ,"`) counts as unset. An empty allow list was never a usable state: the gateway passed it to `cors()`, which refuses every cross-origin read, and logger-service's admin socket skipped its Origin check when the list was empty, which left the log stream open to any site. logger-service reads the same list: it refuses a socket whose Origin header is set and not in the list, and refuses every socket when the list is empty, so set it there too or the admin log stream will not connect. Set it on all of them in production.
- `API_GATEWAY_URL`: where the three UIs proxy `/api/*` calls (default `http://localhost:8080`). Read when the Next config loads, so set it at build time for a production build.
- `COOKIE_SAME_SITE`: goes with `CORS_ORIGINS`. Leave it unset (SameSite=Lax) while the UIs and the API share one site, which includes sibling subdomains: `shop.example.com` and `api.example.com` are one site, so Lax already sends the auth cookies and `none` would only throw that protection away. Set `none` only for genuinely different sites, and note that a UI on a different registrable domain cannot read the CSRF cookie at all, so the cookie-based CSRF token does not work there - the UIs and the API have to share one registrable domain for writes to work. SameSite=None requires Secure, which production turns on, and it requires `CORS_ORIGINS`, because the gateway's Origin check is then the only CSRF control left. The boot guard and `scripts/check-deploy-env.js` both refuse `none` without `CORS_ORIGINS`, and refuse `none` without `COOKIE_DOMAIN` (below).
- `COOKIE_DOMAIN`: the parent domain the CSRF cookie is set on, e.g. `.example.com`. Set it whenever the UIs and the API are not on the same host - `shop.example.com` calling `api.example.com` is that case, and it is one site, so it does **not** need `COOKIE_SAME_SITE=none`. A cookie is scoped to a host, not to a site: a UI on `shop.example.com` cannot read a cookie that `api.example.com` set, so without this every write on every UI fails with a CSRF error while every read keeps working. In production the boot guard refuses to start when `CORS_ORIGINS` names any origin and this is unset, because a deployment that lists UI origins has a UI on another host; set `COOKIE_SAME_HOST=true` if your UIs really are served from the API's own host. A value with a scheme or a path (`https://example.com`, `.example.com/path`) is refused, since the browser would drop the cookie. The three auth cookies stay host-only; only the CSRF cookie takes a Domain, and widening it is safe because the server only ever accepts a value equal to the HMAC of a refresh session the request itself presents.
- `NEXT_PUBLIC_*` URLs for the apps (these are baked in at build time, so rebuild after changing them)
- `NEXT_PUBLIC_SOCKET_URI`: the admin console's log socket - the only app that reads it. Set it in `apps/admin-ui/.env`: Next reads the `.env` beside the app, so the value in the root example never reaches the build, and it is baked in, so a change needs a rebuild. The value is the gateway's own `ws://` or `wss://` address with the `/logs` path (`ws://localhost:8080/logs` locally), for the same reason as the chat socket below: section 1a publishes the gateway and nothing else, so logger-service's own port is not reachable from a browser. The gateway answers that upgrade itself and tunnels it to logger-service, which authenticates the socket as an admin before it accepts it. Unset, the log viewer still opens and says no address is set for the build rather than reconnecting.
- `NEXT_PUBLIC_CHATTING_wEBSOCKET_URI`: the chat socket the storefront (user-ui) and the seller dashboard (seller-ui) open - the only two apps that read it, and the spelling is the code's. Set it in each app's own `.env`: Next reads the `.env` beside the app, so the value in the root example never reaches either build, and it is baked in, so a change needs a rebuild. The value is the gateway's own `ws://` or `wss://` address with the `/chatting` path (`ws://localhost:8080/chatting` locally), which is the only address section 1a publishes: the gateway answers that one upgrade itself and tunnels it to the chatting service, and every HTTP request on the same path still goes through the proxy as before. It cannot be the chatting service's own port, which is private. A deploy that terminates TLS in front of the gateway sets this to the public `wss://` address with the same path. Unset, the site keeps working and the inbox says chat is unavailable rather than reconnecting.

Optional:

- `TRUST_PROXY`: hop count, address list, or `false`. Default trusts private and loopback peers only. Set it to match your load balancer so rate limits see the real client address. `TRUST_PROXY=true` is refused at boot: trusting every hop lets any client choose its own rate-limit bucket with an `x-forwarded-for` header. Use the proxy's address or range instead. The Next apps read the same variable for the contact form (below), where only a hop count is usable. The three admin reconciliation queue routes carry a per-network bucket in front of their guards (120 a minute, one Redis store per route, keyed on the client address) and a per-account bucket behind `isAdmin` (20 a minute). The network bucket needs the same thing every address-keyed limiter needs: the order service must see the client's address, which the default gives when the gateway is on a private address. With `TRUST_PROXY` unset and the gateway on a public address, every admin is counted as the gateway and the queue shares one 120-a-minute ceiling - a shared bucket, not a bypass.
- The contact form, `POST /api/contact` on user-ui, is a mail relay into `CONTACT_INBOX_EMAIL`, and it counts in two Redis buckets: `ratelimit:contact-form:address:<address>`, five messages in ten minutes, and `ratelimit:contact-form:all`, twenty in ten minutes across every caller and every replica. Fixed in the code, no environment override. The shared ceiling is what bounds the mail, because a caller with many addresses cannot be bounded by a per-address bucket: twenty in ten minutes is a hard cap on what a flood can put in the inbox or spend the domain's sending reputation on, and the 429 names the direct email address for anyone caught behind it. The address bucket exists only when `TRUST_PROXY` is a hop count. A route handler has no connecting socket, so with the variable unset (the default), `false`, or an address list, no client address can be established and the shared ceiling is the whole limit. With `TRUST_PROXY=1` the address is the rightmost `x-forwarded-for` entry, the one the proxy appended; whatever the client wrote to the left of it is not read. When Redis cannot be reached the route does not fail open into no limit: `RedisRateLimitStore` answers a Redis failure with `totalHits` 0, which a successful `INCR` never returns, and the route then counts that request in the per-process counter it used before the fix - the same numbers, per instance. An outage therefore leaves the form exactly as safe as it was before the fix rather than unguarded, and no slower: a request waits at most 1.5 s for the store before counting in this process, because the Redis client waits ten seconds for a connection that is not coming.
- `RATE_LIMIT_WEBHOOK_MAX`: requests per minute per IP on `/order/api/create-order`, the Stripe webhook path. Default 1000. The limit is per IP, so Stripe's deliveries are counted against Stripe's own addresses and no browser traffic can spend their budget; a 429 there is a retry Stripe schedules, not a lost event. Raise it if a bulk event or a backlog replay ever exceeds it, and check `TRUST_PROXY` first if every client seems to share one budget.
- `RATE_LIMIT_CREATE_ORDER_ANON_MAX`: unsigned requests per minute per IP on order-service's own `/api/create-order`. Default 30. Deliveries carrying a `stripe-signature` header are never counted and never refused there: that route is the only path that creates a paid order, and an endpoint Stripe disables takes ordering down with it. This bounds the unsigned path only: a flood that sets any `stripe-signature` value is not counted here, because a 429 on a Stripe retry can get the endpoint disabled. The volume backstop for the path is the gateway's `RATE_LIMIT_WEBHOOK_MAX` above, which counts every request on the mount per IP and never reads a header.
- `CORS_ORIGINS` is now read inside order, recommendation and admin services too, by the per-handler origin check on the GETs that write (`packages/middleware/require-browser-origin.ts`). It is still only *required* at boot on the gateway, so a deploy that sets it there alone starts normally and then refuses every browser request to those routes with a 403 while everything else works. Those services log a warning at boot when the list is still the localhost fallback under `NODE_ENV=production`: that warning means the deploy is broken, not noisy. Set `CORS_ORIGINS` on all of them.
- The recommendation read, `POST /recommendation/api/get-recommendation-products`, carries 60 requests a minute per account in Redis under `ratelimit:recommendation-read:<user id>`. Fixed in the code, no environment override. It is a read that writes - the handler scores the catalogue and rewrites the caller's cached picks - so it is bounded per account rather than per address; a person loading the home page stays far under it and a loop does not.
- The admin chat read, `GET /admin/api/chats/:conversationId/messages`, carries 60 requests a minute per admin account in Redis under `ratelimit:admin-chat-read:<user id>`. Fixed in the code, no environment override. Opening a conversation also records an audit row, so the bucket bounds a loop that would otherwise fill the audit log; an operator paging through chats is well inside it.
- The buyer order reads, `GET /order/api/get-user-orders` and `GET /order/api/get-order-details/:id`, share one limiter: 60 requests a minute per account, counted in Redis under `ratelimit:order-buyer-reads:<user id>`. Fixed in the code, with no environment override. One bucket for both because opening an order from the list is two calls, and every caller makes one call per view - nothing polls either route - so a buyer clicking around stays far under it. It keys on the account after `isAuthenticated`, not on the address, so two buyers behind one carrier NAT do not share an allowance. A 429 here means a client looped the endpoint, not that a person used the site; if support ever sees one, look for a retry loop in that client before raising the number.
- The address book writes, `POST /api/add-address`, `DELETE /api/delete-address/:addressId`, `PUT /api/set-default-address/:addressId` and `PUT /api/edit-address/:addressId`, share one limiter: 60 requests a minute per account in Redis under `ratelimit:auth-address-write:<user id>`. Fixed in the code, no environment override. One bucket for four routes because they write the same rows, so a loop that alternates between them is one loop; the key is the account after the guard, not the address, so two buyers behind one carrier NAT do not share an allowance. A person adds or edits an address a handful of times a year.
- `POST /api/follow-shop` and `POST /api/unfollow-shop` share one limiter: 60 requests a minute per account under `ratelimit:auth-follow-write:<user id>`. Fixed in the code. A person follows a shop once; a loop here writes a follow row and a counter per request.
- `PUT /api/update-user-profile` and `PUT /api/update-profile-phone` share one limiter: 60 requests a minute per account under `ratelimit:auth-profile-write:<user id>`. Fixed in the code. One bucket for both because they are the same record and a loop over one is a loop over the other.
- `POST /api/upload-user-image` and `PUT /api/update-profile-picture` share one limiter: 10 requests a minute per account under `ratelimit:auth-avatar-write:<user id>`. Fixed in the code, and deliberately tighter than the three buckets above: each of these stores an image rather than a column, so the work per request is far larger.
- `POST /api/create-shop` carries 3 requests a minute per account under `ratelimit:auth-shop-create:<user id>`. Fixed in the code. An account has one shop, so a second call inside the minute is a loop or an error path, never a person.
- `POST /api/create-stripe-link` carries 5 requests a minute per account under `ratelimit:auth-stripe-link:<user id>`. Fixed in the code. Every call asks Stripe for an onboarding link, so the ceiling protects their budget as well as this service's.
- All six of those buckets are counted inside auth-service, after the identity guard and after the CSRF check on each route, so a request refused for a missing token never spends a bucket and a signed-in loop is bounded even when it arrives around the gateway.
- `RATE_LIMIT_REFRESH_MAX`: refreshes per minute per IP at the gateway's `/api/refresh-token` mount. Default 30. Refresh is an ordinary client action, every 15 minutes per open tab, so the number is sized for several tabs rather than for a login burst.
- `RATE_LIMIT_REFRESH_SERVICE_MAX`: the same ceiling inside auth-service, on the route itself. Default 60, deliberately twice the gateway's so the service can never be the tighter of the two and answer 429 to a normal refresh. Both buckets are keyed on the client address and both depend on `TRUST_PROXY` above: left unset behind a public proxy, every caller shares the gateway's address, and this limiter becomes a site-wide ceiling that logs people out of their own sessions.
- `RATE_LIMIT_BLOG_MAX`: requests per minute per IP on blog-service's authenticated routes, one shared bucket. Default 240, deliberately above the gateway's 200 a minute on `/blogs` so the service can never be the binding control for traffic that comes through the gateway. What it actually covers is traffic that reaches blog-service directly, which needs `INTERNAL_SERVICE_TOKEN` - so it is a backstop for a bypassed or leaked gateway, not a live control. The number is chosen never to fire; if it ever does, something is reaching the service around the gateway and that is the thing to look at. One address is one bucket for all eighteen authenticated routes, so a busy office or a campus NAT shares it; 240 a minute is generous for reading your own posts, and that is the arithmetic anyone lowering it needs to redo. The key is the client address, so it depends on `TRUST_PROXY` above. Per-user would be the better key, but the limiter is deliberately the first handler on every route so it can count unauthenticated hits too - moving it after the auth guard would put it behind the thing it is meant to protect.

- `RATE_LIMIT_SELLER_PUBLIC_READS_MAX`, `RATE_LIMIT_SELLER_SHOP_READS_MAX` and `RATE_LIMIT_SELLER_SHOP_BACKSTOP_MAX`: the four public shop reads on seller-service, in three buckets. The first (default 120) is per client address across the three the shopper's browser issues, `get-seller-products`, `get-seller-events` and `get-reviews`, under `ratelimit:seller-public-reads:<address>`; one shop page view costs three of them. The second (default 600) is per shop across `GET /get-seller/:id`, keyed on the shop id or slug the path names, under `ratelimit:seller-shop-reads:shop:<id or slug>`, because that read is issued by the storefront's own server for every shopper and an address-keyed bucket there is a ceiling on every shop page view in the site. The third (default 6000, ten times the second) is the same route keyed on the caller's address, under `ratelimit:seller-shop-read-backstop:<address>`, because the shop segment is caller-supplied: a caller that invents one per request gets a fresh shop bucket and a fresh Redis key each time, and only the address bucket bounds it. The two address buckets depend on `TRUST_PROXY` above; the shop bucket does not. None of them is the binding limit on a shop page view by default: unless `SELLER_SERVICE_INTERNAL_URL` is set (next bullet), the storefront's read crosses the gateway, where `/seller` is counted at 200 a minute per client address and the client is the storefront server. These buckets decide who is refused first once traffic gets past the gateway, and they are what bounds a caller that reaches the service around it.
- `SELLER_SERVICE_INTERNAL_URL` and `INTERNAL_SERVICE_TOKEN` on user-ui: the address of seller-service and the internal token, set together to take the shop page's profile read off the public edge. The shop page is a server component, so its read of `GET /get-seller/:id` is made by one address for every shopper on the site; through the gateway that address is the storefront server, and the gateway's 200 a minute on `/seller` is a ceiling on the whole storefront, which fails to the shopper as a shop that looks deleted. With both set, the read goes straight to the service carrying `x-internal-service-token`, and the gateway no longer sees it: `RATE_LIMIT_SELLER_SHOP_READS_MAX` (per shop) and `RATE_LIMIT_SELLER_SHOP_BACKSTOP_MAX` are then its only ceilings, and the backstop is keyed on the storefront's own address, so it is a site-wide 6000 a minute, a hundred page views a second, which is set to fire on abuse rather than on a busy storefront - raise it if the storefront outgrows that, it is why the number is a knob. With either value unset nothing changes: the read goes through the gateway as before, the 200 stays binding, and the storefront logs one warning naming the missing variable. Neither variable is `NEXT_PUBLIC_`, so neither value reaches a browser. The address must be the service root, not the gateway: the gateway's `/seller` prefix is its own mount and the service's path has no `/seller` in it. And the token is not optional in the other direction either - seller-service refuses every path but `/`, `/health` and `/ready` without it, so a deploy that sets the address alone gets 403s, which is the warning above.
- `ENABLE_COD`: set `false` to turn cash on delivery off.
- `CARD_PAYMENT_ENABLED`: set `false` to turn card payment off. Unset means on, so a deployment that never sets it keeps taking card exactly as it does today. Set to `false`, the order service refuses the two card routes that ask for the money (`create-payment-session` and `create-payment-intent`) before anything is reserved or charged, and the screens stop listing card - the same shape as `ENABLE_COD`, read the same way, only `false` is off.
- **Withdrawals are not an environment variable.** Whether a seller can ask for their money is a setting on the admin dashboard - "Withdrawals" on the seller-withdrawals screen - stored in `site_config.withdrawalsOpen` and read by the order service at the moment of each decision. There is nothing to set here, and a `WITHDRAWALS_OPEN` left in a deploy's environment is ignored rather than obeyed.
  - **A fresh database, and a deployment that has never flipped it, is CLOSED.** Opening withdrawals is a decision an admin makes on that screen; it is recorded in the admin audit log with who made it and when, and the seller's screen and the console's queue both read the same row, so they cannot disagree.
  - The flip takes effect on the next request each server process answers: no restart, no redeploy, and no cache. A seller with a page already open sees the old state until it reloads; a request already in the queue is unaffected, because closing stops new requests only and the console can still decide and pay what is queued.
  - A value in that column that is not a boolean - a hand edit that wrote the word "true" - closes withdrawals, names itself on the admin screen and is logged once. A read that fails closes them too, which is the direction to be wrong in: refusing a request costs a seller a retry, opening the door costs money that a log line does not bring back.
  - **If you have just deployed this and withdrawals were open before, they are closed now** until an admin opens them on that screen. That is the intended default, not a fault: a deploy that says nothing about the switch has not decided to open it.
  - The column is nullable and an absent one means closed, so there is no data step and no backfill: the schema push in 1b creates nothing to fill in.
- `COOKIE_DOMAIN`: the parent domain the CSRF cookie is set on, e.g. `.example.com`. Set it whenever the UIs and the API are not on the same host. A cookie is scoped to a host, not to a site: a UI on `shop.example.com` cannot read a cookie that `api.example.com` set, so without this every write on every UI fails with a CSRF error while every read keeps working. The three auth cookies stay host-only; only the CSRF cookie takes a Domain, and widening it is safe because the server only ever accepts a value equal to the HMAC of a refresh session the request itself presents. If the UIs and the API are on different registrable domains a cookie cannot be shared at all, and this control cannot work - keep them on one registrable domain.
- `COOKIE_SECURE`: cookie Secure flag. Defaults to on in production, off in development. Only override for a plain-HTTP deploy (never do that for real users).

## 1a. Network exposure

Only the gateway may be reachable from the internet. The services behind it (auth, product, order, seller, blog, admin, chatting, logger, recommendation) must not be published: bind them to the private network and expose only the gateway.

The auth service already requires the shared `INTERNAL_SERVICE_TOKEN` on everything except `GET /`, `/health` and `/ready`, so a client that reaches it directly without the token gets a 403. That makes the token the only thing between the internet and the service, and it is not built for that job: it is shared by every service and every operator, and auth-service trusts `X-Forwarded-For` from one hop (`trust proxy 1`). Anyone holding the token can therefore send their own client address, spend other clients' rate-limit budget as their own, and skip the gateway's limiters altogether. The token is an internal seam, not an internet-facing gate.

## 1b. Before a schema push

`prisma db push` is the only schema path this project has: `prisma migrate dev` is not supported on MongoDB, and `migrate diff --script` refuses to render a script, so there is no migrations directory, no history and no down migration. These three steps stand in for the review and the rollback a migration would give.

**Read the change before it lands.**

    npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma

The human-readable form works on MongoDB (`--script` is the one that does not). Put the output in the release note and read it for three shapes:

- **a drop or a rename.** MongoDB sees a rename as a drop plus a create, and the data does not follow. Ship it as its own release: code that reads both fields, then the push, then a backfill, then the removal.
- **a new unique index on a collection that already has duplicates.** It fails, and a failed index leaves the push half applied. Section 2 lists the checks to run before the push.
- **a new required field.** Documents written before it keep it missing, and Prisma does not match an absent required field in a `where`, so those rows drop out of filters and counters without an error. Section 2a is the backfill.

One release is either additive, or it is a deliberate destructive change with its own release note. Never both.

**Take a snapshot, because there is no down migration.**

Atlas: an on-demand snapshot, with its id in the release note. Self-hosted:

    mongodump --uri "$DATABASE_URL" --out /backup/$(date +%F-%H%M)

That snapshot plus the previous image is the whole rollback. An additive release rolls back by redeploying the old image alone, with no restore at all, which is the real reason for the rule above.

**Order of operations.**

    npx prisma db push            # additive: safe while the old image is still serving
    node scripts/create-email-normalised-index.mjs             # idempotent: puts back what the push removed
    node scripts/create-email-normalised-index.mjs --verify    # gate: must exit 0 before the image starts
    node scripts/backfill-*.mjs   # dry run, read it, then --apply
    deploy the new image
    node scripts/purge-public-verification-files.mjs --apply   # when the release needs it

Additive first, code second, removal last. A release stopped halfway then still leaves the old image working. The boot asserts the schema's own unique indexes now, so a forgotten push stops the order service instead of letting it read old behaviour - on a database the push has never run against, that means it will not start at all until the push does, and the refusal names the collection and the key it is missing. The nine indexes named in section 1b are the floor that check started from, not the whole of it.

`db push` DROPS the sparse unique index on `emailNormalised`. It was measured on a replica set: the push creates the plain `@@index`, `create-email-normalised-index.mjs` creates both, and the next push reports "indexes are now in sync" and removes `emailNormalised_one_account_per_address` from both collections. So the script runs after EVERY push, not only on a fresh database, and it runs BEFORE `--verify`: the create is idempotent (a re-run prints "already present; nothing to create" and exits 0) and puts back what the push removed, and the verify is the gate that proves it happened. A normal deploy therefore repairs the index itself and the gate confirms it, and the only run that stops is the one that should - a collision, where the create exits 1 and names the ids rather than deleting a row. `--verify` alone would only read: it exits 1 on a missing index and changes nothing, so a sequence that ran it without the create would stop a deploy and wait for a person to remember the step. Without it the code keeps working and the refusal branch becomes the only defence, which is the worst shape for a guard: it disappears without saying so.

The order service does not degrade on an unpushed database, it refuses to start. It asserts the indexes its own queries depend on, at boot, and throws when one is missing or the wrong shape: the coupon usage index; the two the withdrawal cap needs, `withdrawal_holds` unique on `shopId` and `withdrawal_requests` unique on `(shopId, idempotencyKey)`; `ledger_entries (idempotencyKey)`; `ledger_refusals (orderId, movementKey, reason)`; `chargeback_disputes (orderId, disputeId)`, the dispute record both of the seller ledger's chargeback arms are planned from; the orders `(shopId, refundStatus)` index the reserved-refund read needs; and the partial unique index on `withdrawal_requests (shopId, payoutReference)` that a script creates rather than the push (step 7 below). The list grows with the queries it guards, so it is named here rather than counted. So the push comes before the new image starts, not after, and a deploy that starts the service first takes it down at boot instead of serving without the guard.

**One exception: the message index (row 383).** The unique index on `message (conversationId, clientMessageId)` cannot be built until every existing row carries a `clientMessageId`, and an old instance writes rows without one. For that release the order inverts: drain the old instances (3a), run `node scripts/backfill-message-client-ids.mjs`, then `npx prisma db push`, then start the new image. The two manual indexes a push cannot express - this one and the sparse unique index on `emailNormalised` (step 11) - are both created after the push and both checked by their script's `--verify`, for the same reason: what the push does not create, the push can also remove. A rolling deploy that keeps old instances serving is not safe for this change. Prisma cannot create a sparse index, MongoDB indexes a missing field as null, so the first row an old instance writes in a conversation builds and the second one in the same conversation is refused with a duplicate key error - the sender is told their message could not be saved, for as long as the last old instance keeps writing. Not corrupt, but a refused send, and it lasts the length of the deploy rather than seconds.

Run `npx prisma generate` before that script if you are working from a checkout rather than the image. The image's build generates the client; a fresh checkout has not, and the script then fails on a field the schema does have - the error names the argument, not the missing client, and reads like a schema problem at three in the morning when it is not one.

## 2. Database

If this release touches `prisma/schema.prisma`, do 1b first: it is the diff review and the snapshot, and the push below has no undo.

After pulling, run:

    npx prisma generate
    npx prisma db push

New indexes added (created automatically by the push, no data change): `orders.sessionId`, `participant.conversationId/userId/sellerId`, `Blog.status+isDeleted+createdAt`, `BlogComment.blogId+createdAt`, `shopReviws.shopsId`, `stock_reservations` (unique `sessionId+productId`, plus `sessionId+state` and `orderId`).

One new column arrives with the same push: `orders.sweepAttemptedAt`, a nullable date the abandoned-order sweep selects and orders on to rotate its page. It is additive, so the push writes no existing row. Do not skip this push: the sweep queries that column, and a database without it throws inside the scheduled job rather than on a page, so the abandoned-order cleanup stops and the site looks fine.

**The admin second factor adds a collection and four columns.** `admin_recovery_codes`, with a unique index on `codeHash` and an index on `userId`, and four nullable fields on `users`: `totpSecretSealed`, `totpEnrolledAt`, `totpPendingSealed`, `totpPendingAt`. The push creates the collection and both indexes, and it writes no existing document because every new field is nullable. The indexes come from the push alone - the auth service does not assert them at boot the way the order service asserts its own - so a deploy that starts the image ahead of the push has the collection and neither index.

The unique indexes below fail to build if old data already breaks them. Run this step **before** `prisma db push` and fix any rows it returns first: a failed index leaves the push half applied. The count is deliberately not in this sentence: it said four while the list held five, and a number here is one more thing to keep true.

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

4. The message index, `message (conversationId, clientMessageId)`. Not a duplicate check but an ordering one: MongoDB treats a missing field as null in a unique index, so every message written before the field existed collides inside its own conversation. Drain the old instances first, then:

       npx prisma generate                              # a fresh checkout has no client; the image's build has one
       node scripts/backfill-message-client-ids.mjs     # sets legacy-<row id>; refuses a clean exit while any row is still missing one
       npx prisma db push                               # now the index builds

   If the push fails on a duplicate key for `message`, the pairs are duplicate `clientMessageId` values inside one conversation, not a connection problem: group by `{ conversationId, clientMessageId }`, delete the duplicates, and run the push again.

5. The open-case index, `order_cases (orderId)` unique over `open` and `awaiting_seller`. Prisma cannot declare a partial index, so a script creates it instead of the push, and MongoDB refuses to build it while one order already holds two open cases - a refused build leaves the release half applied. The check first:

       node scripts/check-open-cases-per-order.mjs      # must exit 0; otherwise it lists the orders that block it
       node scripts/create-open-case-index.mjs

   Exit 2 means it could not read the database at all, which is not a clean answer - a pre-check that cannot see the data must not report clean.

   Both scripts take their connection from `DATABASE_URL` in the environment. They accept no argument and no flag for a URL, so a run without it set falls back to whatever the Prisma client defaults to on that host - the wrong database, or none:

       DATABASE_URL='mongodb://...' node scripts/check-open-cases-per-order.mjs
       DATABASE_URL='mongodb://...' node scripts/create-open-case-index.mjs

   Each blocking order is listed with its open cases, newest last: a person decides which case is the real one and closes the other, because closing the wrong one drops a buyer's claim. A case attaches to the newest help request on the order, by `createdAt` - the request the buyer's button was shown for - and that request is the one that carries `caseOpenedAt`. The filter covers the two open statuses only, so a decided or closed case leaves the index and a legitimate reopen returns to `open` and is covered again. Running the create twice is safe.

6. The ledger's idempotency key, `ledger_entries (idempotencyKey)`. Every money movement writes its ledger row under a key that names the movement, and the unique index is what refuses the second write of it. A database that predates the line fails the push on a duplicate key. The check first:

       node scripts/check-ledger-idempotency-duplicates.mjs      # must exit 0; otherwise it lists the keys and their rows

   Exit 2 means it could not read the database at all, which is not a clean answer - a pre-check that cannot see the data must not report clean. A run that exits 2 has not listed any keys, so nothing is safe to build yet.

   A duplicate here is money, not a formatting problem: either one movement was recorded twice or two movements were given one key, and which of those it is decides whether the shop was paid once or twice. Read the rows it prints - the key, the entry type and direction, the amount, the order, the shop and when each row was written - and keep the row that matches the payment. Deleting a row to make the check pass can remove the record of money that really moved. Run the check again before the push: an empty answer means the index will build. A database written before the field existed is the other state it reports: two or more rows with no key at all, which MongoDB indexes as null, collide with each other rather than in pairs, and none of them is the duplicate to keep - they need keys or removal before the push. A single row with no key does not stop the build: the check warns that the index will build and says to give that row a key, because a second one would stop it.

7. The rail's reference, `withdrawal_requests (shopId, payoutReference)` unique over the rows that carry a reference. Prisma cannot declare a partial index, so a script creates it instead of the push - and a plain `@@unique([shopId, payoutReference])` is not the same guard: MongoDB indexes a missing field as null, so every unpaid request of a shop would collide with the next one and a shop could hold exactly one request that is not paid. MongoDB refuses to build the index while one shop already has two requests carrying one reference, and a refused build leaves the release half applied. The check first:

       node scripts/check-shared-payout-references.mjs      # must exit 0; otherwise it lists the groups that block it
       node scripts/create-withdrawal-reference-index.mjs

   Exit 2 means it could not read the database at all, which is not a clean answer - a pre-check that cannot see the data must not report clean. It also exits 2 when the aggregate's answer cannot be read, because an unreadable answer is not a collection with nothing to repair.

   A shared reference is money: either one transfer was recorded on two requests, or one transfer covered two requests and only one of them was ever recorded. Read the rows the check prints before touching them, and keep the row the rail actually paid - deleting a row to make the check pass can remove the record of money that moved. Running the create twice is safe.

   The create script's own codes, because its 2 is a different fact from the check's: **0** it created the index, **1** one of two things - it refused because rows already share a reference, or the create answered and the index is not on the collection afterwards, which is a server-log question rather than a row to repair - and **2** it could not read the database. A 2 here has created nothing and refused nothing - the index is neither there nor blocked - so it is the connection to fix and then the script to run again, not a row to go and repair.

   This index exists only if that script ran. `prisma db push` cannot create it, and a push that finds the schema in sync leaves an index it does not declare in place, so a later deploy that skips the script keeps the one already built - while a first deploy that skips it serves with no guard at all. That is why the order service refuses to start without it. Both scripts take their connection from `DATABASE_URL` in the environment, like the open-case pair above.

8. Nothing, for the coupon redemption key: `coupon_redemptions (dedupeKey)` unique over the rows that carry a key. It is the same class of index as step 7 - Prisma cannot declare a partial index - and it is the one that no longer asks a person for anything. The order service builds it as it starts (`apps/order-service/src/utils/coupon-redemption-index.ts`), in this order:

   - collapse the keys held by more than one row, keeping the oldest and writing every row it removes to `coupon_redemption_dedupe_records` (same `_id`, plus the row it kept) before deleting it, then lower each affected coupon's `usedCount` to the rows that are left, in the same pass. Same pass, not the same operation: each row goes by its own delete, and each coupon's counter is then lowered with a compare-and-set on the value that was read. A process that dies between the last delete and that write leaves the counter high, and no later boot repairs it, because a boot that finds the index does nothing; the hourly reconcile corrects it, and until then the code refuses a buyer it should admit, which is the safe direction;
   - create the index;
   - read the collection back, and refuse to start unless the key is there, unique, and partial over the rows that carry a key.

   To see what a boot would remove before it removes it, there is a read-only preview that asks the same function the boot asks and writes nothing: `npx ts-node scripts/preview-coupon-redemption-collapse.ts`. It exits 1 when it lists something, which is information, not a gate.

   So a deploy does this: pull, `npx prisma generate`, `npx prisma db push` as usual, then start the order service. On a database that already carries the key the boot does nothing and logs `coupon_redemptions unique key in place: coupon_redemptions_one_use_per_key`. On one that does not, it builds it and logs the keys it collapsed and the rows it archived. If a writer keeps landing duplicates while it builds, or the index it finds is not the key, the service does not start - that is the deploy stopping instead of serving with the guarantee absent. Nothing here needs `DATABASE_URL` on a laptop: it runs in the service, against the database the service uses.

   Stop the previous instance before starting this one on a collection that still has duplicates. The window between the collapse and the build is not one round trip: it is 2 + 2N round trips for N removed rows (an aggregate, a read of the rows it named, one archive insert and one delete per row) plus the build itself, so seconds rather than milliseconds, and it happens up to three times if the first build is refused. A writer that keeps producing the same key for that long can exhaust the attempts and the boot refuses. With nothing writing, the window closes. A clean database collapses nothing and this does not apply at all.

   Rows written before the key column existed carry no key and stay outside the index. They do not block the build, and their count correction is a person's: the duplicate report is `db.coupon_redemptions.aggregate` grouped by `{ orderId, userId, couponId }` over the rows with no `dedupeKey`.

9. The order number, `orders (orderNumber)` unique over the rows that carry a number, and the sequence behind it. `orderNumber` is what a buyer reads out on the phone (ORD-1042), and it is allocated inside the checkout transaction from one counter document. Prisma cannot declare a partial index, and a plain `@@unique` on the column would be wrong the same way the rail's reference was - MongoDB indexes a missing field as null, so every order written before the column existed would collide on one key. So a script creates the index and seeds the counter:

       node scripts/create-order-number-index.mjs            # creates the index and seeds the counter
       node scripts/create-order-number-index.mjs --verify   # check only; exits 1 naming what is missing

   Then the orders that already exist get numbers, oldest first:

       node scripts/backfill-order-numbers.mjs               # dry run: prints the block it would assign
       node scripts/backfill-order-numbers.mjs --apply

   The backfill reserves its block from the counter before it assigns anything, so a checkout running at the same time takes numbers above the block and the two cannot collide; it is safe to run on a live database, and safe to run twice. It refuses, before writing anything at all, when the counter is behind the highest number already on an order: that block would land on numbers in use, the unique index would stop the run partway with the counter already moved, and the refusal names the number it found. Run `create-order-number-index.mjs` first in that case - it raises the counter to the high-water, which is the same repair the service makes at boot - and the dry run reports the same refusal, so it is visible before `--apply`. The order service refuses to start without the index and the counter, so a deploy that skips this stops rather than serving without the guard. `--verify` is also what the e2e flows run against their throwaway database.

10. Every column declared `@db.ObjectId`, checked for rows that are not one. Prisma converts a 24-hex string to an ObjectId on write and refuses anything else with P2023, so no writer in this tree can store a string in one of these columns - and a string that is there anyway was written outside the app, by a hand-seeded demo row, a restore or a one-off script. It is invisible to every read that filters on that column, because the filter carries an ObjectId and MongoDB compares types as well as values: the read answers cleanly while missing the row, and both answers look the same from the code. Run it before a deploy and again before a restore:

       OBJECTID_GATE_DATABASE_URL='mongodb://reader@replica:27017/bingo' \
         node scripts/objectid-gate.mjs --out artifacts --label production-replica

       node scripts/check-objectid-columns.mjs      # the guard alone: same answer, nothing left behind

   That is the guard with a record around it: it runs `scripts/check-objectid-columns.mjs` read-only
   against the database the variable names, writes `artifacts/objectid-gate-<time>.log` and `.json`
   (exit code, commit, host and database name - never the credentials), and exits with the guard's
   own code. Run the guard directly and you get the same answer with nothing left behind, which is
   why the deploy path names the runner. The same thing is available by hand as a workflow:
   `ObjectId gate` in Actions, `workflow_dispatch` only, against the `OBJECTID_GATE_DATABASE_URL`
   secret - it never runs on a pull request, because a database CI creates cannot hold the shape.

   The codes, and they are three answers rather than two:

       0  every column holds ObjectIds, apart from the rows the baseline records
       1  a column holds rows that are not ObjectIds - each one is scratch data to delete or a write
          path this app does not have, and the run names the column, the value and the rows
       2  the run could not decide: it could not read the database at all, the baseline could not be
          read, or this database holds an unaddressable row the baseline does not record. A pre-check
          that cannot see the data must not report clean, and one whose baseline no longer describes
          the database it is pointed at has not answered either.

   A row whose own `_id` is not an ObjectId is the one shape the schema cannot take back: nothing can address that
   row by one, so the repair is delete, reinsert and rewrite every row that refers to it. Those two columns are
   therefore accepted by row id rather than failed on sight - the guard compares them against
   `scripts/objectid-unaddressable.baseline.json`, the same file the migration reads, and exits 2 for a row
   that is not recorded there: a new unaddressable row means the file no longer describes this database, which is
   a different answer from rows to repair. A recorded row this database has never seen is printed and does not
   fail. The reference columns are not affected by that: a string in one of them is still a plain failure, exit 1.

   After any hand-seed or restore, run it before the next deploy - that is the moment a row arrives that no writer in this app produced.

   When it does name rows, `migrate-string-objectids.mjs` makes them agree with the schema: it reports first, converts on `--apply` with each original value recorded in `objectid_migration_backups`, puts them back on `--revert`, and leaves alone any row whose referenced document does not exist - a dangling string made well-typed is worse than one that is obviously wrong. It also leaves alone a row whose own `_id` is not an ObjectId, since nothing can address that row by one, and it exits 2 when such a row is not listed in `scripts/objectid-unaddressable.baseline.json` - the file that records the rows a person has read and accepted, so a new instance of the shape fails the run and the accepted one does not. `scripts/objectid-unaddressable-baseline.mjs` is that comparison on its own, which is how it is tested without a database.

   To repair them, run `DATABASE_URL='mongodb://...' node scripts/migrate-string-objectids.mjs` for the report, the same command with `--apply` to write, and with `--revert` to put every recorded value back. It prints the rows it will change before it changes them, and it exits 2 when an unaddressable row is not in the baseline, so a report-only run is the step before the write.

   It covers `order_events.orderId`, `order_cases.orderId`, `orders.userId`, `orders.shopId`, `order_cases.userId`,
   `order_cases.shopId`, `order_cases.helpRequestId`, `orders._id` and `order_cases._id`. Each offending row is printed with the value a person recognises it by - an order id stored as a plain string prints as the string, such as `orderId ORD-1113` - so a reader can tell scratch data to delete from a write path this app does not have. It reads only, and it takes its connection from `DATABASE_URL` in the environment like the other checks here.

11. Email addresses, which are identifiers and are now read and written in one normalised form (`packages/utils/email.ts`: trimmed and lowercased). Every login lookup normalises before it queries, so a row stored with a capital or a trailing space is an account the lookup stops finding - which is why this check comes before that change reaches a database, not after. It reads only:

       node scripts/check-email-case-duplicates.mjs      # must exit 0; otherwise it names the rows and the collisions

   `--self-check` runs the three findings against rows with no database at all, and `npm run test:unit` runs it on every build: a check whose whole job is to decide whether this is safe to deploy has to be shown to fail, not assumed to work. The three it exercises are the three it has got wrong - a projection that hid the field the divergence check reads, an id printed as "[object Object]", and a collision counted on the stored address instead of the compared value the unique index enforces.

   It answers two questions about the `users` and `sellers` collections. A `NOT-NORMALISED` row is one whose stored address is not already its own trimmed lowercase form: that account cannot be signed into once the lookup normalises, so it is a row to rewrite before the read change lands. A `COLLIDES` group is two or more rows that become one key when they are normalised: which of them is the real account is a person's decision with the rows in front of them, and deleting one to make the check pass can remove somebody's account. Exit 2 means it could not read the database at all, which is not a clean answer - a pre-check that cannot see the data must not report clean.

   It takes its connection from `DATABASE_URL` in the environment, like the other checks here, and it writes nothing.

   Then create the index that makes one address one account:

       node scripts/create-email-normalised-index.mjs            # create it
       node scripts/create-email-normalised-index.mjs --verify    # check only; exit 1 when missing

   `users.emailNormalised` and `sellers.emailNormalised` hold the address as the product compares it, and every identity lookup asks for an equality on that value. The index on it is unique AND sparse: unique because two concurrent registrations can otherwise both pass the existence check and both create - `email` is unique per exact string, so "Zeyad@Example.com" and "zeyad@example.com" are two rows it accepts - and sparse because the column arrived after the data, so a plain unique index would allow exactly one row without a value and would fail to build against a populated collection (E11000). Prisma cannot declare a sparse unique index, which is why this is a script a person runs rather than something `prisma db push` creates; `schema.prisma` carries the plain `@@index` the lookup uses, not the guard. It is safe to run twice, it refuses with the ids when two rows already share an address, and it changes no row. Run it after EVERY `db push`, not only on a fresh database: the push drops this index (it reported "indexes are now in sync" and removed it on a replica set), which is why the order of operations above runs the script and then `--verify`, a gate that exits 1 when the index is missing. Both are needed: the create repairs, the verify proves. On a collision it creates the other collection's index and exits 1, and the closing message says which collection was created and which was refused, so a half-applied run is stated rather than left to be worked out.

   Rows written before the column existed carry no value in it, so the lookup cannot find them by it: they are reached by an exact probe for the stored address, and a successful login fills in both fields. That is why the backfill (setting `emailNormalised` from `email` on every row) comes after this cut rather than before it, and why the unique index is sparse until it has run.

12. The order log's sequence, `order_events (orderId, seq)` unique. The writer derives `seq` from the order's version in the same transaction that writes it, and on a row whose version stored BSON null that derivation can take a number the log already holds: the insert succeeds and the log reads `[1, 1]`, and every reader that folds the log with `orderBy seq desc take 1` then picks between two rows at one number. Nothing in the database refuses it - the collection carries only `_id_`. A unique compound index turns the duplicate into a refused write, and MongoDB refuses to build it over a log that already holds one, so the check first:

       node scripts/order-event-seq-duplicates.js      # must exit 0; otherwise it lists the pairs

   Exit 1 lists duplicate pairs with their row ids and kinds - up to a hundred of them, and the run says when it stopped at the cap - and a person decides which row is the real event: the repair is not to delete one, because the kinds are money facts and a fold that loses one states a different order. Exit 2 means it could not read the database at all, which is not a clean answer - a pre-check that cannot see the data must not report clean. It takes `DATABASE_URL` from the environment like the checks above, writes nothing, and sends one aggregation: group by `{orderId, seq}` and keep the pairs holding more than one row.

   It has to run against the deployment's own database - the one holding real rows - because a scan of an empty or local collection answers 0 and says nothing about the data the index would be built over. No connection string lives in this repository: whoever holds the deployment's `DATABASE_URL` runs it, the same way the checks above are run.

   The index is declared in the schema now: `@@unique([orderId, seq])` on `order_events`, replacing the plain `@@index` on the same pair, because a unique index answers every lookup that one did and two indexes on one key is a second thing to keep true. It is the first thing in the database that refuses a duplicate `seq`, so the scan above is what has to come back 0 before the push that builds it - `prisma db push` builds it on deploy, and a build over a log that already holds a duplicate stops the deploy rather than being skipped.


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

## 2e. Message bodies that are not text (row 119)

`message.content` is `String?` in the schema and MongoDB enforces nothing, so a
raw write can store an object or a number there. Prisma cannot read such a row
back - it throws P2023 while deserializing the page - and one of them used to
take a buyer's or a seller's whole inbox down with it. The read no longer asks
Prisma for that field, so the inbox works with such a row in place; these two
steps clean it up and stop new ones.

Run the repair first, read what it prints, then apply:

    node scripts/backfill-message-content.mjs            # dry run, lists the rows it found
    node scripts/backfill-message-content.mjs --apply    # moves the body to contentNonText, sets content null

It does not delete the body: the stored value is kept, unchanged, in
`contentNonText`, and the row keeps its id, sender, time and place in the
thread. The inbox shows it as "This message can't be shown". Running it twice is
safe, and it must report zero rows before the next step.

**Retention note on `contentNonText`.** That field exists only on the document:
it is not in `prisma/schema.prisma`, and nothing in `apps/`, `packages/` or
`scripts/` names it, so no service can select it and none does. There is no
display path for it and this change does not add one - the value is kept so the
repair is not a delete, not so it can be read back through the app. It stays on
the row until someone removes it deliberately, and it goes wherever the row goes
if the collection is pruned or exported. `prisma db push` neither creates it nor
drops it. Reading it means reading the collection directly, which is the same
kind of access that made these rows possible in the first place.

Then install the validator, which is what refuses a non-string `content` from
any writer, raw ones included:

    node scripts/create-message-content-validator.mjs

Prisma does not manage validators: `npx prisma db push` neither creates this one
nor removes it. The script refuses to install it over rows the repair has not
cleaned, refuses to overwrite a different validator already on the collection,
and proves the rule is enforced with one probe write it then removes.

The integration suite installs this same rule on its own scratch database and
takes it off again, and it never runs either script above. That is deliberate:
the suite has to pass on a database where this section has run and on one where
it has not, so it owns the schema of the database it writes to instead of
depending on the one it was pointed at.

## 2f. The first admin on an empty database

Nothing seeds a staff account. The one thing that writes on boot is the
gateway's `initializeSiteConfig`, which creates the `site_config` singleton and
the category tree; every other admin row is created from an endpoint only an
admin may call. So on a brand-new database there is no path to the first admin
through the product, and until it exists nobody can open the dashboard, verify a
seller or edit a category. The script below is that path: it is ops tooling, run
once by whoever stands the database up.

**Boot order.** Start the stack once and let the gateway come up, so
`initializeSiteConfig` writes `site_config` and the categories. Then create the
admin against that database. The row itself does not depend on the site config;
the order is so the dashboard has something to render the first time it is
opened.

**Create it with the script, not with an insert.**

    read -rs ADMIN_PASSWORD            # typed, never on the command line
    ADMIN_PASSWORD="$ADMIN_PASSWORD" node scripts/create-admin.mjs --email admin@example.com --name "Site admin"

The password is read from `ADMIN_PASSWORD` or from stdin (`--password-stdin`), never
as an argument: an argument lands in the shell history and in the process list, and
this is the one account whose password opens everything. The script has no default
credential - with no password it refuses and says how to pass one.

It writes the whole `users` document through Prisma, so every non-nullable field is
real, and it hashes at bcrypt cost 10 - the cost every route in auth-service writes
(`PASSWORD_HASH_COST` in `apps/auth-service/src/utils/password-hash.ts`). Another
cost still logs in (the first successful sign-in rewrites the hash at 10), but it
makes that login's timing differ from a miss, which is what the dummy compare in
`loginAdmin` exists to hide. The password must satisfy the product's own rule: 8 to
128 characters with an uppercase letter, a lowercase letter and a number.

It refuses, with a sentence, when the address is not an address, when the password
would be refused at sign-up, and when an account with that email already exists - it
never changes an existing account's role. After writing, it reads the row back the
way `loginAdmin` reads it (the whole document, no `select`), so a row the sign-in
form would answer 500 to is reported here instead of a day later at the form.

**Why that read matters.** `loginAdmin` loads the document with
`prisma.users.findUnique({ where: { email } })` and no `select`. Prisma validates
every non-nullable field on the way out, so a hand-written row whose `createdAt` is
null throws P2032 inside the login handler and the route answers 500 - the form says
the product is broken rather than that the row is incomplete. Writing through Prisma
is what keeps every field real.

**What silently fails if a field is wrong.** None of these answer with an error at
write time, which is why the script writes them all.

- `role` left at `user`, or `password` stored as plain text: `loginAdmin` runs
  `bcrypt.compare` against whatever the column holds and answers the same
  "Invalid email or password" for both. Nothing logs which of the two it was.
- `isBlocked` or `isDeleted` missing: the row can still log in, because both
  flags read as falsy, and it is invisible to every admin list and queue, which
  filter `isDeleted: false` - Prisma cannot match a document that does not carry
  a required field. Write both explicitly, as `false`.
- `createdAt` missing: the recipient of every admin notification is the oldest
  admin by `createdAt` (`packages/libs/notify/admins.ts`), and a document
  without that field sorts as the oldest, so this row takes every alert. That
  is the opposite of the "one admin among several" the rule is for.
- `isBlocked: true` or `isDeleted: true`: the login proves the password and then
  answers 403 "your account is currently restricted". That message is different
  from a wrong password on purpose, and it is the only way to tell a blocked
  account from a mistyped password.

`phone`, `avatarId`, `avatarLastChanged` and `tokenVersion` are optional and can
be left out.

## 2g. Delivery pricing: push, seed, then rates

The shipping zone table is reshaped in this release, and the order of these three steps is the whole
of this section.

`prisma db push` adds three columns to `shipping_zones` - `position`, `isFallback` and
`ownerShopId` - adds `shops.shippingMode`, creates the `shipping_zone_methods` collection with its
`zoneKey` index, and **drops `priceMinor`**. It must run before the services that read those columns.
It lands on an empty table, because this deploys onto a clean database: there is no price to carry
across and no backfill to write.

Then price the table, which is what makes the environment sellable:

    npx ts-node -r tsconfig-paths/register scripts/seed-shipping-zones.ts --dry-run   # the plan
    npx ts-node -r tsconfig-paths/register scripts/seed-shipping-zones.ts             # the writes

It creates the six zones - the five geographic ones plus the Rest of Egypt fallback - each with its
first method, `ownerShopId: null` written explicitly on every row, and prices each one from
`SHIPPING_ZONE_DEFAULT_RATES` in `packages/utils/shipping-zones.ts`. Those are a starting set at
Bingo's own platform rates - what a buyer pays a shop with no table of its own - and they are
provisional: one figure per zone, no per-item charge and no free-above waiver anywhere, and
`/dashboard/shipping` is where each one is replaced. Until it is, the card there marks the zones still
charging the seeded figure, and a dashboard banner says the prices on the page are provisional.

Safe to run on every release, which is why it runs on every release. It reads and writes only the
platform's rows - a shop's own table is never touched - it leaves a zone that already exists exactly
as it was, it creates a method only where a zone has none, and it writes a rate only where that zone's
rate is still null. A figure an admin set survives every later run, so an environment priced by hand
is left as it was and a second run is a no-op.

Running the button instead is not a substitute: it creates the same rows with every rate null, which
leaves every checkout refusing until somebody prices all six zones.

Either way, a checkout refuses a destination whose zone has no rate with `shipping_zone_unpriced`,
and the card at `/dashboard/shipping` leads with the count of zones still waiting, so the number
reaches zero as the last one is saved.

## 3. Build

Next.js 16 across all three apps. Build each:

    npx nx build user-ui
    npx nx build seller-ui
    npx nx build admin-ui

Run `npm ci` (not `npm install`) so the lockfile is respected.

## 3a. Give the old process time to drain

Every service drains in-flight work for up to 20 seconds on SIGTERM. Two more bounded steps follow: tearing the server down, up to 3 seconds, and then flushing the log producer, up to 3. So a process needs about 26 seconds before it is killed - 20 + 3 + 3 - and a grace period of 25 is already too short, because it cuts the flush:

- Kubernetes: `terminationGracePeriodSeconds: 30`, which is the default, so leave it.
- Plain docker: `docker stop -t 30`. The default is 10 seconds, which SIGKILLs mid-drain.

`Dockerfile.service` sets neither a `STOPSIGNAL` nor a grace period, so this is the operator's job until it does. A process killed at 10 seconds never finishes the drain and never prints the exit code that says whether it did, which is the point of the sequence.

## 4. Checks

The deploy environment itself:

    node scripts/check-deploy-env.js

It asserts `COOKIE_SAME_SITE`: the value reaches the cookie as-is, so `None` with a capital is accepted by the code and dropped by every browser, and when the value is `none` it asserts the deploy is Secure, because a browser rejects SameSite=None without it, and that `CORS_ORIGINS` is set, because the gateway's Origin check is then the only CSRF control left. The gateway asserts the same thing at boot and refuses to start on a bad value, so this is the early warning rather than the enforcement. `CORS_ORIGINS` is left to the gateway, which parses it strictly and refuses to start in production without it.

    npm run test:unit
    npx nx run-many -t lint build

The e2e and UI browser workflows run on pull requests that touch `tests/e2e/**` or `tests/ui/**`.

## 5. After release

- Admin dashboard: database, disk and Kafka status show real values.
- Place a cash-on-delivery order, then cancel it. Order status and `refundStatus` update once.
- Stripe webhook endpoint receives events (Stripe dashboard, recent deliveries).

## 5a. Confirm the scheduled jobs are still running

Eighteen crons run inside three web processes: twelve in order-service, five in product-service, one in seller-service. A schema change that breaks one throws inside the job, not on a page. Section 2 says it for the abandoned-order sweep: "the cleanup stops and the site looks fine". The pages are not the check; the jobs are.

Each job records its last run in Redis (`packages/libs/job-runs/index.ts`): `cron:last:<jobId>` holds the latest, `cron:history:<jobId>` the last twenty. Each service also publishes the jobs it registered to `cron:registry` at boot, and the admin dashboard builds its list from that registry rather than a list of its own - so a job that is registered in code appears on the page even if it has never run, and a job that has stopped being registered stays visible as "not currently registered". After a release, confirm `startedAt` moved for all eighteen:

    order_mark_abandoned
    order_recovery_emails
    order_confirm_delivered
    order_reconcile_refunds
    order_cleanup_abandoned
    order_refresh_ratings
    order_reconcile_coupon_usage
    order_reconcile_reserved_stock
    order_card_delivery
    case_sweep
    reconciliation_sweep
    order_notifications
    abandoned_cart_daily_reminder
    abandoned_cart_followup_reminder
    abandoned_cart_weekly_cleanup
    abandoned_cart_monthly_cleanup
    product_deletion_cleanup
    shop_deletion_processing

    redis-cli get cron:last:order_mark_abandoned

A last run older than the release either has not ticked yet (check the interval) or is failing. An empty record is not a pass: with Redis down the dashboard shows "Never" in the last-run column (admin-ui/src/app/dashboard/cron-jobs/page.tsx:194) while every replica is running everything.

## 5b. The user-events dead-letter topic

kafka-service parks an event it cannot write after four attempts (three waits of the
3-second tick, about nine seconds, during which the partition behind it is held)
in `users-events-dead-letter`; `KAFKA_DEAD_LETTER_TOPIC` overrides the name. If the
park itself fails, the event is not held for another try: the service logs a
`[kafka-service] dropped` line with the topic, partition, offset, the park error and
the write's reason, and commits past it. A broken dead-letter topic therefore costs
those events, named in the log, and never a stalled partition.

How long a failing event holds its partition. If the broker rejects the park fast
(RECORD_TOO_LARGE, say) it is the nine seconds of retry and no more. If the
dead-letter topic is unreachable and the park hangs instead of rejecting, the shared
client bounds it: `requestTimeout: 5000` with `retries: 2, initialRetryTime: 300`
(`packages/libs/kafka`) is about 15 seconds for the park, so roughly 24 seconds per
failing event in all. A burst of such events costs 24 seconds each, one after another
within a partition.

The dropped line's second offset is the newest offset the commit covers, not the value
sent to Kafka (that is one more). To replay, start at the first offset in the line.
To check what the group has committed, run
`kafka-consumer-groups.sh --describe --group user-events-group --topic users-events`
and read CURRENT-OFFSET for the partition. Grep for the dropped line after any broker
incident on the dead-letter topic.

If instead you see `Error committing users-events offsets` and no dropped line, the
commit itself failed, so the offsets did not move and the records are redelivered and
go round the retry again. That is delay, not loss: do not go looking for a lost record.

The topic is created on the first park, not at deploy time, so nothing appears until the
first event is given up on. Until this release nothing mentioned it anywhere.

Its settings are in `createDeadLetterTopic` (`apps/kafka-service/src/main.ts`): one
partition, `retention.ms=2592000000` (thirty days), `cleanup.policy=delete`. Delete
rather than compaction on purpose. Every record is written with a null key, so
compaction would keep only the newest record per key - that is, the newest park - and
the earlier parks of the same event are what a reader needs to see.

**Those settings only apply at creation.** `createTopics` takes the config entries
when it creates a topic and ignores them for one that already exists, and
`createDeadLetterTopic` treats "already exists" as the ordinary case, so it never
reports the difference. An environment where the topic already exists - anything that
ran this patch before these settings were added - keeps the retention it was created
with until someone alters it on the broker:

    kafka-configs.sh --bootstrap-server <broker> \
      --entity-type topics --entity-name users-events-dead-letter \
      --alter --add-config retention.ms=2592000000,cleanup.policy=delete

That is a deployment step for Zeyad, or for whoever holds the broker credentials: it
needs admin rights on the cluster and the service only ever creates topics, so it
cannot do this for itself. Confirm the result with `--describe` on the same entity,
which should show both settings under "configs".

Nothing reads the topic today: it is a forensic record, and the payload, its origin
topic/partition/offset, the attempt count and the reason travel with the event so a
person can decide what to do with it. Two rules for whoever writes the first replay
tool, both cheap to get wrong:

- **Replay one copy per origin triple** (topic, partition, offset), not one per
  record. Two parks of one event carry byte-identical values and the same
  `x-origin-*` headers; they differ only in `x-attempts` and `x-failed-at`.
- **Per partition, in ascending offset order.** An `add_to_cart` and a
  `remove_from_cart` for one product are state changes: replayed out of order they
  land the wrong state even though each one on its own is idempotent.

The first rule is not tidiness. The merge behind these events dedupes views, carts and
wishlists, but its purchase branch appends whenever the entry says `source: "order"`
and checks nothing against an existing entry (row 576), so a double replay does not
apply a view twice - it puts two purchases in the buyer's history, and the
recommendation service is built from that array.

One case loses an event rather than stalling: a record too large to park. `parkEvent`
throws, like any park failure, and the batch does not keep the event for another try.
It commits past the record and prints the `[kafka-service] dropped` line with the
topic, partition, offset, the park error (RECORD_TOO_LARGE) and the write's reason, so
the record is lost and named, and it cannot hold the partition. It is not reachable
today: the beacon caps every field at 200 characters and the order service writes
purchases straight to the database rather than publishing them, so nothing on the
topic is near the limit. If you see that line with that park error, the record is
still in the origin topic at that offset until its retention runs out, and the comment
above `eventQueue` in `main.ts` records what to park for whoever adds a second
producer.
