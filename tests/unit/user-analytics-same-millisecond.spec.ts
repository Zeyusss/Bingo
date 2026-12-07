// The `equals` arm's one independent job: a write that lands in the same
// millisecond as the read.
//
// `updatedAt` is the arm that carries the race in every other case: Prisma bumps
// it on every `updateMany` that changes the row, so a competing write in a later
// millisecond makes this write's filter miss and the merge re-reads. It cannot
// separate two writes stamped with the same millisecond, and a Mongo Date has
// millisecond resolution, so that window is real - on the right host. On a 1ms
// clock it is out of reach: the write path floor is about 2ms, so the write that
// set the snapshot, this read and the competing write do not fit inside one tick.
// A host whose clock ticks at 10-15ms, ordinary on Windows and on some VMs, stamps
// writes several milliseconds apart identically, and then the state is routine.
// This case pins that state, which is why it exists even though a 1ms host cannot
// produce it.
//
// `actions: { equals: <the array that was read> }` is what makes that filter miss.
// The case below is that window, made deterministic with a fake client: the
// competing write lands between the read and the write, stamped the same
// millisecond, and the only thing that keeps its entry is the `equals` arm.
//
// The client is faked rather than run against Mongo because the window cannot be
// requested from a real clock: a replica set would have to be hit twice inside one
// millisecond, which is a race a test can hope for and not a race it can assert.
import { mergeUserAnalyticsAction } from "../../packages/utils/user-analytics-actions";

// One millisecond, used for the read, for the competing write and for the write
// under test. Nothing here moves the clock.
const sameMillisecond = new Date("2026-12-07T09:00:00.123Z");

type Row = { userId: string; actions: any[]; updatedAt: Date };

const view = (productId: string) => ({
  productId,
  shopId: "shop-1",
  action: "product_view",
  timestamp: new Date("2026-12-07T08:00:00.000Z"),
});

const purchase = (productId: string) => ({
  productId,
  shopId: "shop-1",
  action: "purchase",
  timestamp: sameMillisecond,
});

// A userAnalytics row and the two calls the merge makes, with the row's clock
// pinned to one millisecond: every write leaves `updatedAt` exactly as the reader
// found it, which is what the same-millisecond window looks like.
function fakeClient(initial: Row, afterFirstRead?: (store: { row: Row }) => void) {
  const store: { row: Row } = { row: { ...initial, actions: [...initial.actions] } };
  let reads = 0;
  return {
    store,
    userAnalytics: {
      findUnique: async () => {
        const snapshot = { actions: [...store.row.actions], updatedAt: store.row.updatedAt };
        reads += 1;
        // The competing writer lands here: after this reader took its snapshot
        // and before it writes. That is the window the arm exists for.
        if (reads === 1 && afterFirstRead) afterFirstRead(store);
        return snapshot;
      },
      create: async () => {
        throw new Error("the row exists; the merge must not take the create branch");
      },
      updateMany: async ({ where, data }: { where: any; data: any }) => {
        // A filter with no `updatedAt` is a filter this store accepts: absent
        // means "do not constrain on it". Comparing a missing value as a date
        // would make it NaN and miss every attempt, which is stricter than Mongo
        // and would fail a simplification that the store itself accepts.
        const updatedAtMatches =
          where.updatedAt === undefined ||
          new Date(where.updatedAt).getTime() === store.row.updatedAt.getTime();
        const actionsMatch = where.actions
          ? JSON.stringify(where.actions.equals) === JSON.stringify(store.row.actions)
          : true;
        if (!updatedAtMatches || !actionsMatch) return { count: 0 };
        store.row = { ...store.row, ...data };
        return { count: 1 };
      },
    },
  };
}

it("keeps a competing write that landed in the same millisecond as the read", async () => {
  const client = fakeClient(
    { userId: "buyer-1", actions: [view("p1")], updatedAt: sameMillisecond },
    (store) => {
      // Another writer adds a purchase between this reader's read and its write.
      // Same millisecond, so `updatedAt` alone cannot tell the two rows apart.
      store.row = {
        ...store.row,
        actions: [...store.row.actions, purchase("p9")],
        updatedAt: sameMillisecond,
      };
    },
  );

  await mergeUserAnalyticsAction(client, {
    userId: "buyer-1",
    action: { productId: "p2", action: "add_to_cart", shopId: "shop-1" },
    now: () => sameMillisecond,
  });

  const actions = client.store.row.actions;
  // The competing writer's purchase is still there: the arm made the first write
  // miss, so the merge re-read and merged into the row that won.
  expect(actions.some((item: any) => item.action === "purchase" && item.productId === "p9")).toBe(
    true,
  );
  // And this writer's own entry landed, once.
  expect(actions.filter((item: any) => item.action === "add_to_cart" && item.productId === "p2"))
    .toHaveLength(1);
});
