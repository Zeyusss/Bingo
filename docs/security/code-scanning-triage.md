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
