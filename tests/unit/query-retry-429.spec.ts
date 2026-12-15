// The layer above the interceptor: a React Query client retries on its own, and every
// console's default used to spend that budget on a 429 - two retries in the buyer app,
// three in each console, and a plain `retry: 1|2|3` on eleven per-query overrides, which
// retries anything it is handed. That is the same harm the interceptor's arm caused, one
// layer up, and nothing measured it: every existing case sits below this and drives axios
// directly.
//
// So these cases ask each shipped client's own retry what it does with a 429, the way a
// reviewer did, rather than reading the source.
import { readFileSync } from "fs";
import { join } from "path";
import { queryClient, getCacheStrategy } from "../../apps/user-ui/src/utils/queryConfig";
import { createQueryClient as createAdminClient, queryConfigs as adminConfigs } from "../../apps/admin-ui/src/utils/queryConfig";
import { createQueryClient as createSellerClient, queryConfigs as sellerConfigs } from "../../apps/seller-ui/src/utils/queryConfig";
// The fifteenth client, and the one created inline in a component: the dashboard layout
// mounts this provider, and its three useQuery files go through it rather than through the
// config file. A revert here would be invisible to the cases above, so it is asked directly.
import { dashboardQueryClient } from "../../apps/admin-ui/src/app/shared/components/providers/QueryProvider";

const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");

const refusal = { response: { status: 429 } };
const serverError = { response: { status: 500 } };

type Retry = boolean | number | ((failureCount: number, error: any) => boolean);

const asFunction = (retry: Retry | undefined) => {
  if (typeof retry === "function") return retry as (f: number, e: any) => boolean;
  // `false` retries nothing at all, so it refuses a refusal as surely as the rule above does.
  // It is the 500 case below that such a config cannot pass, which is why the deliberate ones
  // are named in NON_RETRYING rather than dropped from the table.
  if (retry === false) return () => false;
  // A number or a boolean is React Query's own shorthand, and it retries whatever it is
  // handed - including a refusal. One of these in a config is the bug this case exists
  // for, so it is measured as a failure rather than skipped.
  return () => {
    throw new Error(
      `retry is ${JSON.stringify(retry)}: a number retries a 429 as readily as a 500`,
    );
  };
};

const clients: Array<{ name: string; retry: Retry | undefined }> = [
  { name: "buyer default", retry: queryClient.getDefaultOptions().queries?.retry as Retry },
  { name: "buyer critical", retry: getCacheStrategy("critical").retry as Retry },
  { name: "buyer high", retry: getCacheStrategy("high").retry as Retry },
  { name: "buyer medium", retry: getCacheStrategy("medium").retry as Retry },
  { name: "admin default", retry: createAdminClient().getDefaultOptions().queries?.retry as Retry },
  { name: "seller default", retry: createSellerClient().getDefaultOptions().queries?.retry as Retry },
  { name: "admin dashboard provider", retry: dashboardQueryClient.getDefaultOptions().queries?.retry as Retry },
  ...Object.entries(adminConfigs).map(([name, cfg]: [string, any]) => ({
    name: `admin ${name}`,
    retry: (cfg.retry ?? createAdminClient().getDefaultOptions().queries?.retry) as Retry,
  })),
  ...Object.entries(sellerConfigs).map(([name, cfg]: [string, any]) => ({
    name: `seller ${name}`,
    retry: (cfg.retry ?? createSellerClient().getDefaultOptions().queries?.retry) as Retry,
  })),
];

/**
 * The configs that deliberately do not retry, by the name this table gives them.
 *
 * Two, and both were invisible until the filter above them was removed: `admin analytics` and
 * `seller background` set `retry: false`, and the table dropped them on that value instead of
 * asking whether it was deliberate. Named here so the answer is in the file; anything else that
 * sets `false` fails the 500 case below rather than leaving the table.
 */
const NON_RETRYING: string[] = ["admin analytics", "seller background"];

describe("the table keeps every config, so an omission is named", () => {
  it("names only configs that exist, so a stale exemption fails", () => {
    const names = new Set(clients.map(({ name }) => name));
    expect(NON_RETRYING.filter((name) => !names.has(name))).toEqual([]);
  });
});

describe("the configs that do not retry are named, and say so", () => {
  // The exemption is a claim about the config, so it is measured rather than trusted: a name in
  // NON_RETRYING whose config started retrying would otherwise be a comment hiding a retry.
  it.each(NON_RETRYING)("%s retries nothing at all", (name) => {
    const entry = clients.find((client) => client.name === name);
    expect(entry).toBeDefined();
    const decides = asFunction(entry!.retry);
    expect(decides(0, refusal)).toBe(false);
    expect(decides(0, serverError)).toBe(false);
  });
});

describe("no query client spends its retry budget on a refusal", () => {
  it.each(clients)("$name refuses a 429 at every attempt it could make", ({ retry }) => {
    const decides = asFunction(retry);
    expect([0, 1, 2, 3].map((failureCount) => decides(failureCount, refusal))).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it.each(clients.filter(({ name }) => !NON_RETRYING.includes(name)))("$name still retries a 500 within its budget", ({ retry }) => {
    const decides = asFunction(retry);
    // At least the first retry after a 5xx, which is the behaviour this must not take
    // away with the refusal it does take away.
    expect(decides(0, serverError)).toBe(true);
  });
});

describe("the configs carry no numeric retry left to spend on a refusal", () => {
  const files = [
    "apps/user-ui/src/utils/queryConfig.ts",
    "apps/admin-ui/src/utils/queryConfig.ts",
    "apps/seller-ui/src/utils/queryConfig.ts",
  ];

  it.each(files)("%s", (file) => {
    const source = read(file);
    // `retry: 3` and its siblings retry anything, including a 429. The only numeric form
    // left is a zero, which retries nothing at all.
    expect(source.match(/retry:\s*[1-9]\d*\s*,/g) ?? []).toHaveLength(0);
    expect(source).toContain("mayRetryQuery(");
  });

  it("the dashboard's own client, which is not the one in queryConfig, uses the same rule", () => {
    const source = read("apps/admin-ui/src/app/shared/components/providers/QueryProvider.tsx");
    expect(source).toContain("mayRetryQuery(");
    expect(source.match(/retry:\s*\d+\s*,/g) ?? []).toHaveLength(0);
  });
});
