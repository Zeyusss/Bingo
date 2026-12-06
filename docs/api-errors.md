# How this API answers a failure

Every failure is JSON, and every failure carries a `message` a client can show a person.
That is the whole contract. It is one sentence because the tree used to answer in four
shapes and nobody could say which one was correct.

```json
{ "status": "error", "message": "That is not an event this endpoint records.", "code": "invalid_action" }
```

- **The status code is the machine signal.** 400, 401, 403, 404, 409, 422, 429, 500 - a
  client branches on it and does not parse the body to find out what happened.
- **`message` is always present and is always a sentence for a person.** No stack traces,
  no Prisma codes, no empty bodies. If a handler answers 400, someone will read that
  sentence on a screen.
- **`code` is optional and only there when a client acts on it.** Lowercase snake, for
  example `rate_limited`, `amount_mismatch`, `invalid_action`, `upstream_timeout`. If
  nothing branches on it, leave it out; a code nobody reads is a second message to keep
  in sync.
- **A 500 is logged before it is answered.** `errorMiddleware` does that for a thrown
  error. A handler that answers 500 itself logs first, with the error, not the sentence
  it is about to send.
- **A 429 carries `Retry-After` in the header**, in seconds. Not in the body: a header is
  read by the client, by the browser and by anything in between without parsing our
  envelope, and two of the three UIs already read it that way. The body is the envelope
  above with `code: "rate_limited"`.

## Why codes and not prose

`apps/seller-ui/src/utils/axiosInstance.tsx:107` and `:112-113` decide whether to log a
seller out by string-matching the message - `.includes("No refresh token provided")`,
`.includes("suspended")`, `.includes("deleted")`. Both branches are dead today: the first
message is emitted by a `ValidationError`, which is a 400 and never reaches the `is401`
branch, and the string "suspended" appears nowhere in `apps/`. Nobody noticed, because a
message is prose and prose is not a contract. A `code` is.

## What is not covered

Two responses are contracts with something that is not us, and they keep their own shape:

- the Stripe webhook (`order-service`) answers `{ received: true }` and, when it wants a
  retry, `{ received: false }` with a 500 - Stripe reads the status, and the plain-text
  400 for a bad signature is Stripe's own convention;
- the health probe (`packages/middleware/health.ts`) answers `{ status, service, checks }`
  with 200 or 503, which is what a monitor expects.

## Legacy shapes

`{ success: false, message }`, `{ message }` and `{ error }` still appear in older
controllers. They are tolerated - a client reading `message` gets its sentence from all
three - but they are not to be copied, and a handler touched for any other reason should
come out in the shape above.

`node scripts/error-census.js` prints what the tree answers with today, by shape and by
service. `tests/unit/error-envelope.spec.ts` holds every failure to carrying a `message`,
and every 429 to carrying `Retry-After`, so the next handler cannot quietly ship without
one.
