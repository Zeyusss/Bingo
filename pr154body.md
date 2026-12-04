**Two leaks on the same path.**

1. **The unsubscribe token never expired.** It was a pure HMAC of the user id with no issue time, so it worked forever. Every unsubscribe click puts it in a query string, and the error logger wrote `query` and `url` unredacted (only the body went through `deepRedactSensitive`), so a token in a failed request reached the logs topic and every admin log socket: anyone who could read logs could unsubscribe any user permanently.
2. **Uploaded photos reached the log stream.** The redactor's key list held `imagedata`, `filename` and `base64`, so a body key called `image` or `file` matched nothing. The profile upload sends the photo as `image` and fails deterministically when `fileName` is missing, which handed the whole photo to the error logger.

**What changed.**

- `unsubscribeTokenFor` now issues `v1.<issuedAt>.<hmac over userId and issuedAt>`; verification checks the signature, rejects a token dated in the future, and refuses one older than 180 days (`UNSUBSCRIBE_TOKEN_TTL_DAYS`).
- Old links keep working through a **bounded** transition: the legacy pure-HMAC token is still accepted, but only before a cutover date (default 2027-01-15, overridable with `UNSUBSCRIBE_LEGACY_TOKEN_UNTIL`). After that the old never-expiring token stops working, so the leak has an end rather than lasting forever. Chosen over "legacy valid forever" for that reason.
- The error log now passes `query`, `params` and `url` through the same redaction as the body: `redactUrl` blanks the values of sensitive query keys and keeps the path, so a log still says which endpoint failed.
- The key list gains `image`, `file`, `photo`, `avatar`, `cover`, `banner`, `picture` as **exact** names (so `fileId` and `file_url` stay readable) plus `imagebase64` as a substring.

**Tests.** `tests/unit/unsubscribe-token-expiry.spec.ts` (fresh, expired, wrong user, tampered issue time, future-dated, legacy before and after cutover, explicit cutover) and `tests/unit/log-redaction.spec.ts` (nested token, URL token, image/file/photo keys, file ids preserved). 87 suites / 481 tests green.
