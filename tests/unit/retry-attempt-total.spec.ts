// One read, two layers that retry, and the number that was written down twice and disagreed.
//
// The seller console's interceptor repeats one send up to its own budget, and the query client
// above it spends a second budget on the failure the interceptor handed back. Each rule is tested
// on its own - the interceptor's in the request manager's specs, the query layer's in
// retry-policy.spec.ts - and the product of the two was not.
//
// What this file establishes is the product of the two configured budgets, for the failure the
// retry rule exists for: a 500 carrying the package's own catch-all code, which is deliberately
// retryable at both layers. It does not observe twelve requests leaving a client - nothing here
// drives the manager's queue or renders the page, so this is the arithmetic the two settings
// imply, not a count taken off the wire. A measurement of reads per page load, six of them on the
// withdrawals panel, is a different unit and a different scope, and this file neither confirms nor
// corrects it.
//
// The two settings are read from the app rather than copied into this file. A copy is a second
// place to edit, and the version of this spec that had copies stayed green when MAX_RETRIES was
// changed from 3 to 5 and when the query default was changed from 3 to 2: it was pinning itself.
import { createQueryClient } from "../../apps/seller-ui/src/utils/queryConfig";
import { requestManager, resolveRetries } from "../../apps/seller-ui/src/utils/requestManager";

const catchAll500 = { response: { status: 500, data: { code: "INTERNAL_SERVER_ERROR" } } };

// The manager's own number, read off the object the app uses. It is readable on the class for this
// reason: a copy here would be a second place to edit, and the cast this line replaced yielded
// undefined when the field was renamed, which resolveRetries read as no default supplied and
// answered with three - so the case carrying the claim stayed green while the app's number moved.
const managerRepeats = requestManager.MAX_RETRIES;

// One send plus the repeats the manager grants a GET. `enqueue` passes `this.MAX_RETRIES`
// explicitly (requestManager.ts:225), so the app never takes `resolveRetries`' own default
// parameter; that parameter is passed here for the same reason the app passes it.
const sendsPerAttempt = 1 + resolveRetries({ method: "GET" }, {}, managerRepeats);

// The query client the app builds, asked the question it asks itself. The wallet read sets no
// retry of its own, so the default options decide.
const client = createQueryClient();
const queryRetry = client.getDefaultOptions().queries?.retry as (
  failureCount: number,
  error: unknown,
) => boolean;
const queryAttempts =
  1 + [1, 2, 3, 4, 5].filter((failureCount) => queryRetry(failureCount, catchAll500)).length;

it("the manager's budget is repeats: three, so four sends", () => {
  expect(managerRepeats).toBe(3);
  expect(sendsPerAttempt).toBe(4);
});

it("the query layer's budget is attempts: three", () => {
  // `failureCount < budget` means a budget of three accepts the failures counted 1 and 2, so the
  // read is attempted three times. That is the off-by-one this file exists to keep visible.
  expect(queryAttempts).toBe(3);
});

it("so one wallet read costs twelve sends", () => {
  expect(sendsPerAttempt * queryAttempts).toBe(12);
});
