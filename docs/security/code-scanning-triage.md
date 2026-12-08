# Code scanning triage

Measured on master with the CodeQL default setup. Read this before working
through the open alerts.

## Missing rate limiting is expected

On 2026-12-07 the CSRF rule has 8 open alerts and the rate limiting rule has 27,
all 27 in apps/order-service/src/routes/order.routes.ts. The rate limiting ones
are the design, not a backlog. Rate limiting here is applied at the edge, on the
gateway mounts, not per route: scripts/check-route-guards.js counts 60
state-changing routes with no limiter of their own and 16 limited mounts at the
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
cookie sessions - packages/middleware/isAuthenticated.ts tries the Authorization
header and then every name in ACCESS_TOKEN_COOKIE_NAMES off req.cookies - so
neither alert is a bearer-only false positive, and neither is a gap. Read the
routes rather than the alert's line:

chatting-service has one route file, src/routes/chat.routes.ts, and six routes.
The two that mutate both carry a CSRF check from packages/middleware/csrf.ts:
POST /create-user-conversationGroup runs isAuthenticated, hasUserAccount, userCsrf
and then its own limiter; DELETE /message/:messageId runs isAuthenticated and
anyCsrf, which is the right check for a route that admits any authenticated role
rather than being narrowed to one. The other four are GETs and read only.

recommendation-service has one route in its whole routes directory:
GET /get-recommendation-products, running cookieParser, isAuthenticated,
hasUserAccount, requireBrowserOrigin and its own limiter. There is no mutating
route under that mount, which is why the alert lands on the parser.

So neither alert is closed as a gap and neither is dismissed as noise. They stay
open with this enumeration as the record, and the recommendation one closes when
that route becomes a POST: a GET that writes is the real defect underneath it -
the handler rewrites the caller's cached picks - and CSRF cannot cover it, which
is why requireBrowserOrigin is on the chain. The conversion is scheduled work
because it moves the route method, its caller in the user-ui and the spec that
pins it; until then the origin check is what the route has, and that choice is
written here rather than left to be rediscovered.

What would make this wrong, and each of these is a reason to treat the alert as a
real finding: a mutating route added under either mount without a role-scoped CSRF
check; a route that reads a refresh cookie without isAuthenticated in front of it;
or another GET that writes, anywhere, since no CSRF check can protect a method the
browser sends on its own.
