# error-handler

Shared error types and the Express error middleware used by every service.

- `index.ts` - error classes (`ValidationError`, `AuthError`, `NotFoundError`, `ForbiddenError`, ...) with status codes.
- `error-middleware.ts` - the final middleware that turns thrown errors into JSON responses; development includes the stack.
- `send-api-error.ts` - helper for writing an error response without throwing.

## The shape a failure is answered in

`docs/api-errors.md` is the rule: JSON, a `message` a client can show, a `code` only where
a client acts on it, and `Retry-After` in the header on a 429. `sendApiError` writes the
plain two-field shape; a handler that has a code to give writes the same three fields by
hand. `node scripts/error-census.js` counts what the tree does today.
