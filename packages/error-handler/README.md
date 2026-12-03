# error-handler

Shared error types and the Express error middleware used by every service.

- `index.ts` - error classes (`ValidationError`, `AuthError`, `NotFoundError`, `ForbiddenError`, ...) with status codes.
- `error-middleware.ts` - the final middleware that turns thrown errors into JSON responses; development includes the stack.
- `send-api-error.ts` - helper for writing an error response without throwing.
