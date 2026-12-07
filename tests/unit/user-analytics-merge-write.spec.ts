// The write side of the buyer's action history: the guard that decides whether a
// merge lands, and what happens when it never does.
//
// Two things are pinned here that the integration specs cannot reach. The first is
// the `equals` arm: the concurrency case is satisfied by either arm, so a tree with
// the arm deleted stays green - and the hole row 576 closed reopens without a sound.
// The case below holds the store's stamp still, which is the one state where the
// `updatedAt` arm cannot tell two writers apart and the array comparison is all
// there is. The second is the exhaustion contract: ten attempts that all find the
// row changed must be reported to the caller, because the caller is what decides
// what a failure costs, and a merge that returns as if it had landed is a lost
// event that looks applied.
//
// The client is a fake on purpose. The store's behaviour that matters here is one
// line of Mongo filter semantics - a write lands only if every field in `where`
// still matches - and the fake states it, so the case runs without a replica set and
// without a race that has to be won by timing.
import {
  MAX_MERGE_ATTEMPTS,
  mergeUserAnalyticsAction,
} from "../../packages/utils/user-analytics-actions";

const at = new Date("2026-01-01T00:00:00.000Z");

const purchase = (productId: string) => ({
  action: "purchase",
  productId,
  shopId: "s1",
  source: "order" as const,
});

const sameArray = (a: any[], b: any[]) => JSON.stringify(a) === JSON.stringify(b);

// A store with one buyer row, a read that can be made stale, and a write stamp that
// does not move - the last of those is what makes the two arms distinguishable.
const fakeStore = (initial: { actions: any[]; updatedAt: Date } | null) => {
  const store = {
    row: initial
      ? { userId: "u1", actions: [...initial.actions], updatedAt: initial.updatedAt }
      : null,
    // A read that hands back an older copy of the row than the store holds: what a
    // writer sees when another writer landed between its read and its write.
    staleRead: null as null | { actions: any[]; updatedAt: Date },
    staleReadsLeft: 0,
    // Every write lands with this stamp, so two writes carry the same `updatedAt`
    // and the stamp arm matches both.
    writeStamp: at,
    // Set to force a result instead of applying the filter.
    forcedCount: undefined as number | undefined,
    guards: [] as any[],
  };

  const client = {
    userAnalytics: {
      findUnique: async () => {
        if (store.staleRead && store.staleReadsLeft > 0) {
          store.staleReadsLeft -= 1;
          return {
            actions: [...store.staleRead.actions],
            updatedAt: store.staleRead.updatedAt,
          };
        }
        return store.row
          ? { actions: [...store.row.actions], updatedAt: store.row.updatedAt }
          : null;
      },
      create: async ({ data }: any) => {
        store.row = { userId: data.userId, actions: [...data.actions], updatedAt: at };
        return data;
      },
      updateMany: async ({ where, data }: any) => {
        store.guards.push(where);
        if (store.forcedCount !== undefined) return { count: store.forcedCount };
        if (!store.row) return { count: 0 };
        const stampMatches =
          where.updatedAt instanceof Date &&
          where.updatedAt.getTime() === store.row.updatedAt.getTime();
        const actionsMatch =
          where.actions?.equals === undefined ||
          sameArray(where.actions.equals, store.row.actions);
        if (!stampMatches || !actionsMatch) return { count: 0 };
        store.row = {
          userId: store.row.userId,
          actions: [...data.actions],
          updatedAt: store.writeStamp,
        };
        return { count: 1 };
      },
    },
  };

  return { client, store };
};

it("keeps an entry that landed while this writer was reading, even when the stamp is the same", async () => {
  const { client, store } = fakeStore({ actions: [], updatedAt: at });

  // The first writer reads, merges and writes. The store stamps the write with the
  // same instant it read, which is the case the `updatedAt` arm cannot see: any
  // second writer that read before this one holds a stamp that still matches.
  await mergeUserAnalyticsAction(client, {
    userId: "u1",
    action: purchase("p1"),
    now: () => at,
  });
  expect(store.row?.actions.map((entry: any) => entry.productId)).toEqual(["p1"]);

  // The second writer read the row before that write landed: empty array, same stamp.
  store.staleRead = { actions: [], updatedAt: at };
  store.staleReadsLeft = 1;

  await mergeUserAnalyticsAction(client, {
    userId: "u1",
    action: purchase("p2"),
    now: () => at,
  });

  // What the row holds. Without the `equals` arm this is ["p2"] - the first
  // purchase gone, and nothing reports it.
  expect(store.row?.actions.map((entry: any) => entry.productId).sort()).toEqual([
    "p1",
    "p2",
  ]);

  // The assertion that carries the behaviour: the write after the stale read carried
  // the array that read returned, so the store could refuse it. Delete the `equals`
  // block and this is `undefined` while the line above loses an entry.
  expect(store.guards[1].actions).toEqual({ equals: [] });
});

it("reports an exhausted write instead of returning as if it landed", async () => {
  const { client, store } = fakeStore({ actions: [], updatedAt: at });

  // Every attempt finds the row changed by another write.
  store.forcedCount = 0;

  await expect(
    mergeUserAnalyticsAction(client, {
      userId: "u1",
      action: purchase("p1"),
      now: () => at,
    }),
  ).rejects.toThrow(/was not written/);

  // The bound is the bound: it stops after MAX_MERGE_ATTEMPTS rather than looping.
  expect(store.guards).toHaveLength(MAX_MERGE_ATTEMPTS);
});
