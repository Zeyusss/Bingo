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
  ...Object.entries(adminConfigs)
    .filter(([, cfg]: [string, any]) => cfg.retry !== false && cfg.retry !== undefined)
    .map(([name, cfg]: [string, any]) => ({ name: `admin ${name}`, retry: cfg.retry as Retry })),
  ...Object.entries(sellerConfigs)
    .filter(([, cfg]: [string, any]) => cfg.retry !== false && cfg.retry !== undefined)
    .map(([name, cfg]: [string, any]) => ({ name: `seller ${name}`, retry: cfg.retry as Retry })),
];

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

  it.each(clients)("$name still retries a 500 within its budget", ({ retry }) => {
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
