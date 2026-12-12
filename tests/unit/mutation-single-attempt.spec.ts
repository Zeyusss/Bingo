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

  it("keeps a retry for reads, so the fix is scoped to writes", () => {
    const client = build();
    const queries = client.getDefaultOptions().queries ?? {};
    expect(typeof queries.retry === "function" || typeof queries.retry === "number" || queries.retry === true).toBe(true);
  });
});
