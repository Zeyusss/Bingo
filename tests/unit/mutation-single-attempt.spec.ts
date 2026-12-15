// A write is never repeated after a 5xx or a dropped connection, in all three apps.
// One click on Save used to issue
// three identical PUTs when the server answered 5xx, because the mutations default counted
// failures and never looked at what had happened; the toast then told the person to check
// before sending again about a request the app had already repeated twice.
//
// These assertions read the object the app actually installs (createQueryClient is what
// provider.tsx hands to QueryClientProvider), not a copy of the predicate.

import { createQueryClient as createSellerClient } from "../../apps/seller-ui/src/utils/queryConfig";
import { createQueryClient as createAdminClient } from "../../apps/admin-ui/src/utils/queryConfig";
import { createOptimizedQueryClient as createBuyerClient } from "../../apps/user-ui/src/utils/queryConfig";

const apps: Array<[string, () => any]> = [
  ["seller", createSellerClient],
  ["admin", createAdminClient],
  ["buyer", createBuyerClient],
];

const serverError = () =>
  Object.assign(new Error("Internal Server Error"), {
    response: { status: 500, data: { message: "boom" } },
  });

describe.each(apps)("%s app: a write is not repeated after a 5xx", (_name, build) => {
  it("installs no retry for mutations", () => {
    const client = build();
    const mutations = client.getDefaultOptions().mutations ?? {};
    expect(mutations.retry).toBe(false);
  });

  it("issues exactly one attempt for a 5xx, where it used to issue three", async () => {
    const client = build();
    const write = jest.fn().mockImplementation(async () => {
      throw serverError();
    });

    const mutation = client.getMutationCache().build(client, {
      mutationFn: write,
      retry: client.getDefaultOptions().mutations?.retry,
      retryDelay: 0,
    } as any);

    await expect(mutation.execute(undefined)).rejects.toThrow("Internal Server Error");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("keeps a retry for reads, so the fix is scoped to writes", async () => {
    const client = build();
    const read = jest.fn().mockImplementation(async () => {
      throw serverError();
    });

    // Row 2297: count the attempts rather than read the configured value. The old assertion
    // accepted any number, so `retry: 0` passed it; and two of the three apps install a
    // function rather than a number, so a pinned value would prove the admin app alone.
    // MUTATION: set the app's queries.retry to 0 (or delete it) and this must fail, because
    // the failing read is then attempted once.
    const query = client.getQueryCache().build(client, {
      queryKey: ["mutation-single-attempt", _name],
      queryFn: read,
      retry: client.getDefaultOptions().queries?.retry,
      retryDelay: 0,
      // No cache retention: the built Query's gc timer keeps jest's event loop alive after the
      // assertions, on the failing path as well as the passing one, and jest.unit.config.js sets
      // no forceExit. The assertion below counts attempts inside fetch, so it does not need the
      // entry to survive.
      gcTime: 0,
    } as any);

    await expect(query.fetch()).rejects.toThrow("Internal Server Error");
    expect(read.mock.calls.length).toBeGreaterThan(1);
  });

  it("issues exactly one attempt for a 5xx that carries a route code", async () => {
    // The composition the retry rule exists for, at the boundary the app installs: a route that
    // decided something writes a code, and a code is an answer, so the query layer must not
    // spend a second attempt asking the same question. A prose-only 5xx is the case above and
    // stays retryable; this is the other half, and without it a change that dropped the code
    // branch from mayRetryQuery would leave every client-level case green.
    const client = build();
    const read = jest.fn().mockImplementation(async () => {
      throw Object.assign(new Error("RECORD_UNREADABLE"), {
        response: { status: 500, data: { code: "RECORD_UNREADABLE" } },
      });
    });
    const query = client.getQueryCache().build(client, {
      queryKey: ["coded-5xx-single-attempt", _name],
      queryFn: read,
      retry: client.getDefaultOptions().queries?.retry,
      retryDelay: 0,
      gcTime: 0,
    } as any);

    await expect(query.fetch()).rejects.toThrow("RECORD_UNREADABLE");
    expect(read.mock.calls.length).toBe(1);
  });
});
