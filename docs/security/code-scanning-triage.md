# Code scanning triage

Measured on master with the CodeQL default setup. Read this before working
through the open alerts.

## Missing rate limiting is expected

On 2026-12-07 the CSRF rule has 8 open alerts and the rate limiting rule has 27,
all 27 in apps/order-service/src/routes/order.routes.ts. Both figures are from
that date, the day before the recommendation route became a POST (f5444f0f), so a
later scan may report one fewer CSRF alert; that difference is that conversion,
not a finding that needs rediscovering. The rate limiting ones are the design, not
a backlog. Rate limiting here is applied at the edge, on the gateway mounts, not
per route: scripts/check-route-guards.js, run on 2026-12-09, counts 53
state-changing routes with no limiter of their own and 27 limited mounts at the
edge, and that split is deliberate. CodeQL asks whether the handler in front of it
has a limiter in its own chain, so it fires on every route that relies on the
mount and the number grows with the route table. Expect it to grow, and do not
read the count as work.

What would make this wrong, and each of these is a reason to add a limiter at the
registration and say why there: a route reachable without passing the mount (the
gateway is one hop away, which is why POST /api/refresh-token carries its own
bucket); a mount serving two audiences with different budgets; a bucket keyed on
the caller's address where a shared carrier address would pool unrelated people
(key it on the account after the guards); or a route whose cost is far above its
neighbours, such as a Stripe call or an image upload, where the mount's budget is
not the right size.
## Missing CSRF: the two mount-level alerts

On 2026-12-08 two alerts from the CSRF rule sit on a mount rather than on a
handler: one in apps/chatting-service/src/main.ts where the router is mounted at
/api, and one in apps/recommendation-service/src/routes/recommendation.routes.ts
where the cookie parser is mounted on a single route. Both services do accept
cookie sessions - packages/middleware/isAuthenticated.ts builds a candidate from
every name in ACCESS_TOKEN_COOKIE_NAMES off req.cookies, appends the Authorization
bearer last, and takes the first live candidate as the request's identity, so the
cookies are tried first - so neither alert is a bearer-only false positive, and
neither is a gap. Read the
routes rather than the alert's line:

chatting-service has one route file, src/routes/chat.routes.ts, and six routes.
The two that mutate both carry a CSRF check from packages/middleware/csrf.ts:
POST /create-user-conversationGroup runs isAuthenticated, hasUserAccount, userCsrf
and then its own limiter; DELETE /message/:messageId runs isAuthenticated and
anyCsrf, which is requireCsrf(["user", "seller"]) - narrowed on purpose, so an
admin's token is not accepted on a buyer's or seller's request. The route admits any
authenticated role; the check does not. The other four are GETs and read only.

recommendation-service has one route in its whole routes directory:
POST /get-recommendation-products, running cookieParser, isAuthenticated,
hasUserAccount, requireBrowserOrigin, userCsrf and its own limiter. It writes the
caller's cached picks, and the POST carries the same role-scoped CSRF check as the
chatting-service writes. The route-level origin check also remains necessary because
this service has no origin backstop. The recommendation alert was valid for the old
GET/parser chain; the method and CSRF gap described by that alert are fixed at
f5444f0f. If a scan still reports it, check whether the alert predates that commit
rather than treating the old GET description as current evidence.

Six routes are all this service serves under the mount. One root GET in main.ts
sits outside it, returns a static string and writes nothing, so there is no route
outside the mount with a session or a write on it - which is the question the
enumeration above would otherwise leave open.

The chatting-service mount alert remains a separate item to assess against its
route inventory. The recommendation alert described the old GET that wrote the
caller's cached picks; f5444f0f changed that route to POST and added userCsrf after
the guards. The route retains requireBrowserOrigin because recommendation-service
has no origin backstop. Do not carry the old GET finding forward as an open gap; if
the scanner still shows the alert, confirm whether it has refreshed against the
fixed route before changing or dismissing it.

What would make either alert a real finding: a mutating route added under either
mount without a role-scoped CSRF check; a route that reads a refresh cookie without
isAuthenticated in front of it; or another GET that writes, anywhere, since no CSRF
check can protect a method the browser sends on its own.

## The global cookie-parser alert (#469, js/missing-token-validation at apps/order-service/src/main.ts:91)

Settled as a false positive, against a gate rather than against a reading.

The alert sits on the middleware that parses cookies for every request, so by itself
it says nothing about any one route. What decides it is whether every mutating route
that authenticates by cookie carries its CSRF check, and that is
`scripts/check-route-guards.js` - step "Every route carries its guard" in
`scripts/guard-manifest.json`, enforced by `tests/unit/route-guards.spec.ts` inside
`npm run test:unit`. It reads every route file by mount plus the app-level
registration in `apps/order-service/src/main.ts`, fails closed on a registration it
cannot follow, and judges each chain against nine CSRF rules: `missing-csrf`,
`csrf-position` (after the identity guard and before the handler),
`csrf-role-mismatch`, `csrf-any-too-wide`, `csrf-after-limiter`,
`csrf-unscoped-write`, `dead-csrf-exemption`, `csrf-check-binding` and
`csrf-issuer-on-write`.

The run at `6b4871ff` printed this, computed from the handlers it had just read:

    route guards: 301 handlers read, 62 public entries
    csrf census: 178 mutating, 153 with an identity guard on the registration, 153 of those also carrying a CSRF check, 15 with neither

The other 25 mutating registrations take their guard at the router level, which the
rules above judge, or are one of those 15. Those 15 are in the gate's public
allowlist, one entry and one reason each: thirteen auth-service login, registration,
verify and password routes; the Stripe webhook `POST /api/create-order`, proved by
its signature header, where a token would break Stripe's retries; and
`POST /product/api/abandoned-cart/unsubscribe-by-link`, a signed one-click link
opened from a mail client that has no session.

The gate bites, which is the half a green run cannot show: removing `userCsrf` from
`POST /product/api/cart/add` reds the run with `cart.routes.ts:25 POST
/product/api/cart/add reads the auth cookies and changes something but carries no
CSRF check (userCsrf, sellerCsrf or anyCsrf from packages/middleware/csrf.ts)` - the
parenthetical is the part that says which names count - and the census moves with
it: `16 with neither (1 NOT in the public allowlist)`. Re-run
`node scripts/check-route-guards.js` and read the census line rather than trusting
these numbers.

What would make it a real finding: a mutating route that reads the auth cookies and
is added without a CSRF check, or one added with no guard at all and no allowlist
entry - both of which the run above fails on.
