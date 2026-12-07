// The buyer's action history.
//
// `userAnalytics.actions` is one array on the buyer's row, and two services write
// it: the kafka consumer for storefront events, and the order service for a
// completed purchase. Each used to read the array, change its own copy and write
// the whole array back, so two writers at the same moment left one of the entries
// behind - and nothing retried it, because the call that lost the entry had
// already reported success.
//
// So the merge and the write that guards it live here, once, and the caller passes
// the client it is working through: the root client in the consumer, a transaction
// handle where a caller has one. An entry can only be lost again if a writer is
// added that does not come through here. Row 576.

// Row 643: the identity of the broker record an action arrived on, as
// `topic:partition:offset`.
//
// A batch whose offset commit fails is delivered again and every event in it is
// applied a second time - main.ts says so in its own commit catch. Most actions
// survive that: a cart add is a state and does not stack, a removal removes, and
// a purchase never arrives from a broker record at all. A view is the one that
// appends, so every view in a redelivered batch appended again on every further
// failed commit. The duplicates are not only wrong counts: the array is capped
// oldest-first at 100, so they evict the buyer's real older actions, and a buyer
// who had fewer than ten of them is pushed over the threshold that decides
// between the newest-active shelf and a scored one built on inflated views.
//
// The offset is the identity that separates a replay from a second look: the same
// record delivered again carries the same offset, a buyer opening the same product
// twice does not. It is stored on the entry so a replay finds its own.
export const ANALYTICS_ORIGIN_FIELD = "__origin";

export type AnalyticsAction = {
  action: string;
  productId?: string | null;
  shopId?: string | null;
  // The broker record this action came from, when it came from one. Absent for a
  // purchase, which the order service records from the order it committed.
  origin?: string;
  // Who is recording it. Only the order service may record a purchase: the
  // storefront beacon knows a session, not a sale, so an event claiming one is
  // ignored rather than counted (row 138). Every other action is recorded
  // whoever sends it, which is why this is not a second copy of the action list.
  source?: "order" | "event";
};

// How many times a merge is re-read and retried when another write lands on the
// row first. Each attempt re-reads, so the bound is how many competing writes one
// event tolerates.
export const MAX_MERGE_ATTEMPTS = 10;

// The array is capped so one buyer's history cannot grow without limit. It is
// oldest-first, so the oldest entries are the ones that go.
//
// Every path goes through this, including the two removals: base applied the cap
// after the removal branches and the rewrite returned before it, so the cap held on
// the paths that could not exceed it and was skipped on the ones that can. They can
// now: the order service appends a purchase per order line and has no cap of its
// own, so a buyer with a long history and a removal was the case that grew the
// array past the bound and kept it there.
export const MAX_STORED_ACTIONS = 100;

// The array carries one fact under two names. The order service used to write
// `timeStamp: Date.now()` - an epoch number, capital S - where everything else writes
// `timestamp: Date`. Nothing in apps/ or packages/ reads either key, so nothing breaks
// today, but a consumer outside this repo would see both shapes for the same fact.
// The rewrite happens here, on the write path, because every write already walks the
// whole array to apply the cap: one write leaves the array uniform, with no migration
// script and no change to any read.
const normalise = (actions: any[]): any[] =>
  actions.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    if (!("timeStamp" in entry)) return entry;
    const { timeStamp, ...rest } = entry;
    return {
      ...rest,
      timestamp: rest.timestamp ?? new Date(timeStamp as number | string),
    };
  });

const capped = (actions: any[]): any[] =>
  actions.length > MAX_STORED_ACTIONS
    ? actions.slice(actions.length - MAX_STORED_ACTIONS)
    : actions;

// The merge itself, with no I/O: what the `actions` array looks like once this
// action is in it. It never mutates the array it is handed - the caller keeps
// using that array as the value it compares against.
export const mergeAnalyticsAction = (
  stored: any[],
  incoming: AnalyticsAction,
  at: Date,
): any[] => {
  const updatedActions = normalise([...stored]);
  const actionExists = updatedActions.some(
    (entry: any) =>
      entry.productId === incoming.productId && entry.action === incoming.action,
  );

  const entry = () => ({
    productId: incoming.productId,
    shopId: incoming.shopId,
    action: incoming.action,
    timestamp: at,
    ...(incoming.origin ? { origin: incoming.origin } : {}),
  });

  // A view is a thing that happened, not a state: two views of one product are
  // two entries, so it is not deduped - except against its own delivery. A record
  // the broker hands over again (row 643) carries the origin it carried the first
  // time, so it finds the entry it already made and appends nothing; a second look
  // by the buyer is a different record with its own offset and still counts.
  if (incoming.action === "product_view") {
    const replayed =
      !!incoming.origin &&
      updatedActions.some(
        (item: any) =>
          item?.action === "product_view" &&
          item?.productId === incoming.productId &&
          item?.origin === incoming.origin,
      );
    if (!replayed) updatedActions.push(entry());
  } else if (incoming.action === "purchase") {
    // A purchase is a thing that happened too, and the order service records it
    // from the order it just committed. Anything else claiming one is ignored:
    // the beacon cannot attest a sale, so a forged or duplicated event must not
    // reach the array at all (row 138).
    if (incoming.source === "order") updatedActions.push(entry());
  } else if (
    // A cart or wishlist entry is a state the buyer is in, so a second
    // add of the same product does not stack.
    ["add_to_cart", "add_to_wishlist"].includes(incoming.action) &&
    !actionExists
  ) {
    updatedActions.push(entry());
  }
  // remove "add to cart" when "remove from cart" is triggered
  else if (incoming.action === "remove_from_cart") {
    return capped(
      updatedActions.filter(
        (stored: any) =>
          !(
            stored.productId === incoming.productId &&
            stored.action === "add_to_cart"
          ),
      ),
    );
  }

  // remove "add to wishlist" when "remove from wishlist" is triggered
  else if (incoming.action === "remove_from_wishlist") {
    return capped(
      updatedActions.filter(
        (stored: any) =>
          !(
            stored.productId === incoming.productId &&
            stored.action === "add_to_wishlist"
          ),
      ),
    );
  }

  return capped(updatedActions);
};

export type MergeUserAnalyticsInput = {
  userId: string;
  action: AnalyticsAction;
  // Columns written with every merge: the beacon's country, city and device.
  extraFields?: Record<string, any>;
  // Columns written only when this call creates the row, which needs the same
  // clock the entry was stamped with.
  createFields?: (at: Date) => Record<string, any>;
  // The clock, injectable so a test can pin the timestamp an entry carries.
  now?: () => Date;
};

// Merge one action into the buyer's row, and write it only if the row is still
// the one that was read.
//
// The compare-and-swap is what makes two writers safe: `actions` is the value
// being merged, so a writer that changed it makes the filter miss and this
// attempt's copy is thrown away instead of overwriting theirs. `updatedAt` is
// carried for the row whose `actions` is absent, which a Json `equals` filter
// cannot match at all.
//
// A merge that cannot be written is reported, not swallowed: the caller decides
// what a failure costs. What it must never do is leave the event looking applied.
export const mergeUserAnalyticsAction = async (
  client: any,
  input: MergeUserAnalyticsInput,
): Promise<void> => {
  const now = input.now ?? (() => new Date());
  const extraFields = input.extraFields ?? {};

  for (let attempt = 1; attempt <= MAX_MERGE_ATTEMPTS; attempt++) {
    const existing = await client.userAnalytics.findUnique({
      where: { userId: input.userId },
      select: { actions: true, updatedAt: true },
    });

    const stored = Array.isArray(existing?.actions)
      ? (existing.actions as any[])
      : [];
    const at = now();
    const nextActions = mergeAnalyticsAction(stored, input.action, at);

    if (!existing) {
      try {
        await client.userAnalytics.create({
          data: {
            userId: input.userId,
            lastVisited: at,
            actions: nextActions,
            ...(input.createFields ? input.createFields(at) : {}),
            ...extraFields,
          },
        });
        return;
      } catch (error: any) {
        // Another event for the same buyer created the row between the read and
        // this write. The unique index on userId is what catches it; the retry
        // merges into the row that won instead of replacing it.
        if (error?.code === "P2002") continue;
        throw error;
      }
    }

    // Two arms, and they are not equal partners. `updatedAt` is the one that
    // carries the guard: Prisma bumps it on every `updateMany` that changes the row,
    // so a write landing between this read and this write makes the filter miss.
    // That is a dependency on Prisma's behaviour rather than on anything this code
    // says, and its failure is silent - the day `@updatedAt` stops being applied
    // inside `updateMany`, this guard stops guarding and every test still passes.
    // The concurrency specs and analytics-guard-arms are what would go red, which is
    // the only reason the dependency is safe to have.
    //
    // The `equals` arm is what separates two writes stamped the same millisecond,
    // and the host decides whether that happens. On a 1ms clock it does not: the
    // write path floor measured about 2ms (300 sequential guarded writes, smallest
    // gap 2ms), so the write that set the snapshot, the loser's read and the
    // winner's write do not fit inside one tick. A host whose clock ticks at 10-15ms
    // - ordinary on Windows and on some VMs - stamps writes several milliseconds
    // apart identically, and then the state is routine. That is the class this arm
    // is for, and tests/unit/user-analytics-same-millisecond.spec.ts pins it:
    // dropping the arm fails that case.
    //
    // Neither arm subsumes the other. The timestamp sees a write that leaves
    // `actions` alone - the recommendation handler's `recommendations`/`lastTrained`
    // write (apps/recommendation-service/src/controllers/recommendation.ts:141)
    // bumps `updatedAt` and does not touch the array, which an `equals` on the array
    // cannot see. This arm sees two writes whose timestamps are identical, which the
    // timestamp cannot. There is no upsert on this path either: the row is written
    // by `create` (P2002 means another writer created it, and the attempt retries)
    // and by `updateMany`, nothing else.
    const guard: Record<string, any> = {
      userId: input.userId,
      updatedAt: existing.updatedAt,
    };
    if (Array.isArray(existing.actions)) {
      guard.actions = { equals: existing.actions };
    }

    const { count } = await client.userAnalytics.updateMany({
      where: guard,
      data: {
        lastVisited: at,
        actions: nextActions,
        ...extraFields,
      },
    });

    if (count > 0) return;
  }

  throw new Error(
    `userAnalytics for user ${input.userId} was not written: ` +
      `${MAX_MERGE_ATTEMPTS} attempts each found the row changed by another write. ` +
      `The ${input.action.action} event for product ${input.action.productId} was not recorded.`,
  );
};
