# Admin second factor

The admin account is the only account that moves money, decides cases, pays sellers and
verifies shops. It used to be protected by a password alone. This is the record of what was
built, why it is shaped this way, and what an operator has to do.

## What it is

TOTP (RFC 6238, SHA-1, six digits, thirty seconds) with ten single-use recovery codes. The
second factor lives in `auth-service` and only there: it is the only service that sees the
password, owns the `users` row, owns the refresh-session store and mints tokens.
`admin-service`, `order-service`, `blog-service` and `product-service` verify a token and load
the account; they gained a refusal and nothing else.

## Where it is enforced

Every admin route in every service carries `isAdmin` (`packages/middleware/authorizeRoles.ts`),
and `scripts/check-route-guards.js` fails a registration that lacks it, so the guard is the
one place the factor is checked:

- The access token carries `amr`, the authentication methods the session proved
  (`["pwd"]`, `["pwd","totp"]`, `["pwd","recovery"]`). `isAuthenticated` records it per account
  and `isAdmin` refuses an admin identity without a second factor, `403 MFA_REQUIRED`.
- The refresh token carries the same `amr` and the refresh handler copies it. A refresh can
  never add a method, and an admin session without one is ended at the refresh rather than
  handed a new token.
- `verifyAccessTokenWithDb` applies the same rule to the admin log socket.
- `GET /api/logged-in-admin` answers `401 MFA_REQUIRED` for a password-only session, so the
  admin app cannot sit inside a shell whose every request is refused.

Gated by the above: admin-service (all 60 admin routes), order-service's admin case, refund,
withdrawal and order routes, blog-service's admin routes, product-service's admin routes, the
admin log socket.

Not gated, and why:

| Surface | Why not |
| --- | --- |
| `POST /api/login-admin` and the four `/api/admin-mfa/*` pre-session routes | They are the door: no session exists yet. They run on a single-use challenge cookie. |
| `/admin/api/sliders/active` | Public read, the homepage sliders. |
| Buyer notification routes on the admin mount | `hasUserAccount`, not an admin session. |
| Cron-job routes | `INTERNAL_SERVICE_TOKEN`, not a person. |
| Health endpoints | Liveness. |

## The money routes need a code, not just a session

A twelve-hour session is long enough that "it was minted with a second factor" stops being a
statement about the person at the keyboard. So the six actions that move money also need a
code entered within the last fifteen minutes, recorded per session by
`packages/libs/auth/recent-reauth.ts` and enforced by
`packages/middleware/requireRecentAdminMfa.ts`:

- `POST /order/api/admin/seller-withdrawals/:id/decide`
- `POST /order/api/admin-settle-refund/:orderId` (the hand-payout record)
- `POST /order/api/cases/:id/decision`, `/reopen`, `/settle-refund`, `/clear-unattributed`,
  `/clear-refund-owed`

The refusal is the seller payout-destination guard's: `403 REAUTH_REQUIRED` with a sentence the
screen acts on, or `503 REAUTH_UNAVAILABLE` when the marker could not be read. The admin app
turns the 403 into a code prompt (`apps/admin-ui/src/utils/adminStepUp.tsx`), posts the code to
`POST /api/admin-mfa/step-up`, and retries the request once.

Deliberately not stepped up: reassigning a case, asking a seller a question, repairing a row,
and the reconciliation and cash-closing queues. None of them moves money; they remain covered
by the session's factor.

## Session length

- Admin refresh session: **12 hours** (`packages/libs/auth/session-ttl.ts`), and the cookie's
  `maxAge` is the same number. Access tokens stay at 15 minutes.
- Re-prompts: a new browser or device, the end of the twelve hours, and every factor change.
- A factor change (enrol, replace, regenerate codes, the reset script) bumps `tokenVersion` and
  revokes every refresh token of the account, so no session minted before it survives.
- The order matters: the revoke runs **before** the write that bumps the version, and a sweep
  runs after it. A refresh token hands out an access token carrying the row's current version, so
  a revoke that ran after the bump would leave a window in which a session refreshes straight
  back in with the new version. A revoke that fails before the write leaves the factor unchanged,
  so the admin retries rather than ending up enrolled with sessions still able to renew.
  `tests/unit/token-version-bump-paired.spec.ts` enforces this on every bump site in the tree,
  and it is the census that found these three flows unpaired before this cut landed.

## Recovery

Ten codes are issued at enrolment and shown once. Each is stored as a SHA-256 hash bound to the
account (`admin_recovery_codes`), works once, and the security page shows how many are left.

There is no button that turns the factor off, and no environment switch that turns it off for
everyone. An operator who has lost the app and the codes is handled on the server:

```
node scripts/reset-admin-2fa.mjs --email admin@example.com --yes
```

It prints the account's email and id, clears that one account's seed, pending enrolment and
codes, bumps its session generation, and writes an audit row (`admin.mfa_reset`, or
`admin.mfa_reset_failed` when it changed nothing) naming the account and the operator. The next
sign-in is a forced enrolment. It is imported by no part of the app, and a case fails if that
changes.

## Keys

The seed is sealed with AES-256-GCM (`packages/libs/auth/secret-box.ts`), a random IV per write,
and the tag checked on the way out.

- `ADMIN_TOTP_KEY` (optional) — 32 bytes as 64 hex characters or base64.
- Otherwise the key is derived from `ACCESS_TOKEN_SECRET` with HKDF. No new required variable,
  so a deploy that forgets one cannot fail to boot because of this.

**Set `ADMIN_TOTP_KEY` before rotating `ACCESS_TOKEN_SECRET`.** Rotating that secret already
ends every session; without an explicit key it would also make every enrolment unreadable, and
each admin would need the reset script.

### The key is checked at boot

The first boot writes a fingerprint of the key it sealed with (an HMAC of a fixed label under
the key, so it cannot be reversed into the key) into one row of `admin_mfa_key`. Every boot
compares it. The answers:

- **No row.** Nothing has been enrolled yet. The fingerprint is written and the service starts
  normally. This is the state every new deployment is in, and it is not an error.
- **Same key.** Nothing happens.
- **Different key.** The service does not exit — it serves buyers and sellers, and this
  condition affects admins only. Instead:
  - `/ready` answers `503` with `checks.deployment: "down"`, so the release's own smoke test
    fails and the deploy rolls back instead of serving a broken admin sign-in. `/health` stays
    `200`.
  - every admin sign-in that proves the password is refused with `503` and the sentence naming
    the variable that moved, the ways back, and the recovery-code route. A wrong password still
    gets the ordinary refusal, so the state of the deployment is not readable without it.
  - the sentence is logged once, at boot, prefixed `FATAL`.

To recover: restore the previous value and restart, or — if the change is deliberate — set
`ADMIN_TOTP_KEY_ROTATED=accept` for one boot. That accepts the new key, rewrites the
fingerprint, logs that every enrolment has to be redone, and clears the refusal; remove the
variable afterwards, since it only has anything to accept on the boot where the key changed.
Recovery codes are hashed rather than sealed, so an admin holding one can sign in and re-enrol
without the script; everyone else needs `scripts/reset-admin-2fa.mjs --email ... --yes`.

### A different key at a later enrolment

Enrolment and replacement both compare the current key with the recorded fingerprint before the
codes are handed over, so a second enrolment under a different key fails loudly at the moment
someone is looking at the screen rather than at the next boot.

## Day one, per admin

1. Sign in with the password. Existing sessions end at this deploy: the token the browser holds
   has no second factor, and the guard refuses it.
2. The sign-in screen asks for the key instead of the dashboard. Add it to an authenticator app
   — type the key in groups of four, or tap the `otpauth://` link on a phone — and enter the
   code the app shows.
3. Save the ten recovery codes. They are shown once.
4. After that: one code per device per twelve-hour shift, and one code every fifteen minutes on
   the money screens.

Typed keys rather than a QR code is a decision, not a limitation: a QR would mean a new
dependency or a hand-written encoder. Enrolment cannot complete without a working code, so a
mistyped key costs a retry, not a lockout, and the `otpauth://` link covers the phone case.

## What a case proves

- `tests/unit/admin-mfa-guard.spec.ts` — one case per `amr` shape against the real guard and the
  socket path, including a token minted before the claim existed.
- `tests/unit/admin-step-up-guard.spec.ts` — the money guard's three answers.
- `tests/unit/admin-mfa-sign-in.spec.ts` — no session before a code, single-use challenges, the
  five-code limit, replay refusal, recovery codes, enrolment.
- `tests/unit/admin-totp.spec.ts` — the RFC 6238 vectors, one value from an independent
  implementation, the drift window.
- `tests/unit/admin-secret-box.spec.ts` — sealing, tampering, key sources.
- `tests/unit/token-version-bump-paired.spec.ts` — every place that moves a session generation, and that the revoke which ends the same account's session is in the same block, before the write.
- `tests/unit/admin-mfa-key.spec.ts` — the boot check's four answers, the rotation flag, `/ready`
  failing with the deployment check down while `/health` stays up, and the admin sign-in refusal
  with its sentence and no challenge cookie.
- `tests/unit/reset-admin-2fa-script.spec.ts` — the script's refusals, its audit row, and that
  nothing in the app loads it.
- `tests/unit/admin-login-two-step.spec.tsx` — the screen's two steps.
