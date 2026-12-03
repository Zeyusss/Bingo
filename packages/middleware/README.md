# middleware

Express middleware shared by the services.

- `check-internal-token.ts` - rejects requests that do not carry the internal service token (fails closed).
- `isAuthenticated.ts`, `verify-access-token.ts`, `authorizeRoles.ts` - JWT verification and role checks.
- `health.ts` - `/health` and `/ready` endpoints.
- `logging.middleware.ts` - request and error logging into the logger service.
- `plain-body-fields.ts` - keeps raw string body fields from being parsed.
