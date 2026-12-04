**The bug.** The logger WebSocket checked the admin once, at upgrade, and never again. Admin access tokens last 15 minutes, so a socket opened at login kept streaming logs long after its token expired, and an admin who was blocked, deleted or demoted kept watching until they closed the tab.

**The fix.**

- `adminSocketIdentity` replaces the boolean check: it returns the admin id and the token's own expiry, and refuses a token with no `exp` at all (every admin access token this app issues has a 15 minute expiry, so one without it was not issued here).
- The upgrade handler stores `{ userId, tokenExpiresAtMs }` against the socket.
- A sweep every 60 seconds re-reads each connected admin and closes the socket with 4401 when the token has expired, or 4403 when the admin is blocked, deleted, demoted, or their row is gone. A database error during the sweep is logged and skipped: a blip must not drop every admin watching logs.

**Tests.** `tests/unit/logger-socket-revalidation.spec.ts` covers identity + expiry capture, refusal of an expiry-less token, and each close reason. The existing `admin-socket-auth` tests now sign tokens with the expiry real tokens carry. 85 suites / 461 tests green.
