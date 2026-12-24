import { escapeRegex } from '@packages/libs/validation/escape-regex';
import prisma from '@packages/libs/prisma';
import { stringKeyedOrderIdsFor, withBothTypeScope } from '@packages/utils/shop-scoped-orders';
import { unsubscribeUrlFor } from '@packages/utils/unsubscribe-token';
import { sendEmail } from '@packages/mail';
import { buyableProductWhere } from "@packages/libs/mongo/buyable-product";
import { CART_EMAIL_LEASE_MS, claimableCartWhere } from '../utils/cart-claim-filters';



interface AbandonedCartData {
  userId: string;
  userEmail: string;
  userName: string;
  cartItems: Array<{
    id: string;
    name: string;
    price: number;
    quantity: number;
    image?: string;
  }>;
  totalAmount: number;
  lastUpdated: Date;
}



export interface ExcludedCarts {
  total: number;
  outOfStock: number;
  unpublishedProduct: number;
  alreadyOrdered: number;
  accountMissing: number;
}

interface AbandonedCartPageOptions {
  hoursThreshold: number;
  page: number;
  limit: number;
  search?: string;
  filter?: string;
}

const buildCartForUser = (user: { id: string; email: string; name: string | null }, items: any[]): AbandonedCartData => {
  const cartItems = items.map((item) => ({
    id: item.product.id,
    name: item.product.title,
    price: parseFloat((item.product.sale_price || item.product.regular_price).toString()),
    quantity: item.quantity,
    image: item.product.images?.[0]?.url || null,
  }));
  const totalAmount = cartItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const lastUpdated = items.length === 0
    ? new Date(0)
    : items.reduce((latest, item) => (item.updatedAt > latest ? item.updatedAt : latest), items[0].updatedAt);
  return {
    userId: user.id,
    userEmail: user.email,
    userName: user.name || 'Valued Customer',
    cartItems,
    totalAmount,
    lastUpdated,
  };
};

// One definition of "an abandoned cart line" and "a buyer who has not abandoned
// anything", shared by the admin list (getAbandonedCartsPage), the recovery
// sweep (getAbandonedCarts) and the stats behind the header cards. They used to
// each carry their own copy, so the card above the list counted a different set
// than the list under it.
const abandonedLineWhere = (thresholdDate: Date) => ({
  updatedAt: { lt: thresholdDate },
  product: buyableProductWhere,
});

// A buyer who already placed an order since the window opened has not
// abandoned anything.
const usersWithLiveOrder = async (
  userIds: string[],
  thresholdDate: Date,
): Promise<Set<string>> => {
  const live = new Set<string>();
  if (userIds.length === 0) return live;
  // Both types the owner column holds: a buyer whose order carries their id as a plain string read
  // as never having bought, and the recovery sweep then emailed them about a cart they had already
  // converted. `{ in: userIds }` is the batch form, and the scope takes it as it stands.
  const userIdFilter = { in: userIds };
  const stringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", userIdFilter);
  const liveOrders = await prisma.orders.findMany({
    where: withBothTypeScope(
      {
        status: { in: ["Paid", "Pending"] },
        createdAt: { gte: thresholdDate },
      },
      "userId",
      userIdFilter,
      stringKeyedIds,
    ),
    select: { userId: true },
  });
  for (const order of liveOrders) live.add(order.userId);
  return live;
};

/**
 * Paginated abandoned carts for the admin list. The expensive work (loading
 * cart items with their products and one user lookup per cart) only happens
 * for the requested page of users; the scan that decides who is stale reads
 * just userId + updatedAt. The old implementation loaded every stale cart
 * item and every user before slicing out 10 rows.
 */
export const getAbandonedCartsPage = async ({
  hoursThreshold,
  page,
  limit,
  search = '',
  filter = 'all',
}: AbandonedCartPageOptions): Promise<{ carts: AbandonedCartData[]; totalItems: number; excluded: ExcludedCarts }> => {
  const thresholdDate = new Date(Date.now() - hoursThreshold * 60 * 60 * 1000);

  // One row per buyer, counted in the database. The scan used to pull every
  // stale cart row into Node just to count them and find each buyer's latest
  // touch, which grows with cart lines instead of with buyers.
  //
  // The search is part of the same query. Resolving matching buyers first
  // meant a fixed cap on that list silently dropped every buyer past it, and
  // the total and the pagination were then computed from what survived.
  const needle = search.trim() ? escapeRegex(search.trim()) : '';
  const grouped = await prisma.cart_items.groupBy({
    by: ['userId'],
    where: {
      ...abandonedLineWhere(thresholdDate),
      ...(needle
        ? {
            user: {
              is: {
                OR: [
                  { email: { contains: needle, mode: 'insensitive' } },
                  { name: { contains: needle, mode: 'insensitive' } },
                ],
              },
            },
          }
        : {}),
    },
    _count: { _all: true },
    _max: { updatedAt: true },
  });

  let userEntries = grouped
    .map(
      (row) =>
        [
          row.userId,
          {
            count: row._count._all,
            lastUpdated: row._max.updatedAt ?? new Date(0),
          },
        ] as [string, { count: number; lastUpdated: Date }],
    )
    .sort((a, b) => b[1].lastUpdated.getTime() - a[1].lastUpdated.getTime());

  // Every buyer with a stale line in this window, whatever their lines point
  // at. The difference between this and the list is what the page reports as
  // left out, so nobody wonders where a cart went.
  const everyStale = await prisma.cart_items.groupBy({
    by: ['userId'],
    where: {
      updatedAt: { lt: thresholdDate },
      ...(needle
        ? {
            user: {
              is: {
                OR: [
                  { email: { contains: needle, mode: 'insensitive' } },
                  { name: { contains: needle, mode: 'insensitive' } },
                ],
              },
            },
          }
        : {}),
    },
    _count: { _all: true },
  });
  const staleIds = everyStale.map((row) => row.userId);
  const liveOrderUserIds = await usersWithLiveOrder(staleIds, thresholdDate);

  // A buyer whose account is gone, or has no email, cannot be mailed and is
  // skipped by the recovery sweep, so the list leaves them out too.
  const actionableIds = userEntries.map(([userId]) => userId);
  const mailable = new Set(
    actionableIds.length === 0
      ? []
      : (
          await prisma.users.findMany({
            where: { id: { in: actionableIds } },
            select: { id: true, email: true },
          })
        )
          .filter((user) => !!user.email)
          .map((user) => user.id),
  );
  userEntries = userEntries.filter(
    ([userId]) => !liveOrderUserIds.has(userId) && mailable.has(userId),
  );

  const kept = new Set(userEntries.map(([userId]) => userId));
  const excluded: ExcludedCarts = {
    total: 0,
    outOfStock: 0,
    unpublishedProduct: 0,
    alreadyOrdered: 0,
    accountMissing: 0,
  };
  const actionable = new Set(actionableIds);
  const noActionableLine: string[] = [];
  for (const userId of staleIds) {
    if (kept.has(userId)) continue;
    excluded.total += 1;
    if (liveOrderUserIds.has(userId)) excluded.alreadyOrdered += 1;
    else if (actionable.has(userId)) excluded.accountMissing += 1;
    else noActionableLine.push(userId);
  }
  if (noActionableLine.length > 0) {
    const lines = await prisma.cart_items.findMany({
      where: { userId: { in: noActionableLine }, updatedAt: { lt: thresholdDate } },
      select: {
        userId: true,
        product: { select: { status: true, stock: true, isDeleted: true } },
      },
    });
    const unpublished = new Set<string>();
    for (const line of lines) {
      const product: any = line.product;
      if (!product || product.isDeleted === true || product.status !== 'Active') {
        unpublished.add(line.userId);
      }
    }
    // Each buyer is counted once: a deleted or unpublished product wins over
    // a sold-out one.
    for (const userId of noActionableLine) {
      if (unpublished.has(userId)) excluded.unpublishedProduct += 1;
      else excluded.outOfStock += 1;
    }
  }

  if (filter === 'recent') {
    const cut = new Date(Date.now() - 24 * 60 * 60 * 1000);
    userEntries = userEntries.filter(([, e]) => e.lastUpdated >= cut);
  } else if (filter === 'multiple-items') {
    userEntries = userEntries.filter(([, e]) => e.count > 1);
  }

  // high-value needs each cart's total, so only then do we load every
  // candidate's items; the other filters paginate before loading anything.
  const loadCartsFor = async (userIds: string[]): Promise<AbandonedCartData[]> => {
    if (userIds.length === 0) return [];
    const [users, items] = await Promise.all([
      prisma.users.findMany({
        where: { id: { in: userIds } },
        select: { id: true, email: true, name: true },
      }),
      prisma.cart_items.findMany({
        where: { userId: { in: userIds }, ...abandonedLineWhere(thresholdDate) },
        include: {
          product: {
            select: { id: true, title: true, images: true, regular_price: true, sale_price: true },
          },
        },
      }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const itemsByUser = new Map<string, any[]>();
    for (const item of items) {
      // A hard-deleted product leaves the relation null, and the admin list
      // renders item.product.id/.title/.images straight off it, so a single
      // such line threw the whole page. The email path already filters with
      // withProductNotDeleted; this decouples the admin list from the sweep
      // that clears the row.
      if (!item.product) continue;
      if (!itemsByUser.has(item.userId)) itemsByUser.set(item.userId, []);
      itemsByUser.get(item.userId)!.push(item);
    }
    const carts: AbandonedCartData[] = [];
    for (const userId of userIds) {
      const user = userById.get(userId);
      const userItems = itemsByUser.get(userId);
      if (!user || !user.email || !userItems || userItems.length === 0) continue;
      carts.push(buildCartForUser(user, userItems));
    }
    return carts;
  };

  if (filter === 'high-value') {
    const allCarts = await loadCartsFor(userEntries.map(([userId]) => userId));
    const valuable = allCarts.filter((cart) => cart.totalAmount >= 100);
    const start = (page - 1) * limit;
    return { carts: valuable.slice(start, start + limit), totalItems: valuable.length, excluded };
  }

  const totalItems = userEntries.length;
  const pageUserIds = userEntries.slice((page - 1) * limit, page * limit).map(([userId]) => userId);
  const carts = await loadCartsFor(pageUserIds);
  return { carts, totalItems, excluded };
};

export const getAbandonedCarts = async (hoursThreshold = 24): Promise<AbandonedCartData[]> => {
  try {
    const thresholdDate = new Date(Date.now() - hoursThreshold * 60 * 60 * 1000);

    const abandonedCartItems = await prisma.cart_items.findMany({
      where: abandonedLineWhere(thresholdDate),
      include: {
        product: {
          select: {
            id: true,
            title: true,
            images: true,
            regular_price: true,
            sale_price: true
          }
        }
      }
    });

    const liveOrderUserIds = await usersWithLiveOrder(
      [...new Set(abandonedCartItems.map((item) => item.userId))],
      thresholdDate,
    );

    // Group cart items by user for processing

    const cartsByUser = new Map<string, any[]>();
    for (const item of abandonedCartItems) {
      if (!cartsByUser.has(item.userId)) {
        cartsByUser.set(item.userId, []);
      }
      cartsByUser.get(item.userId)!.push(item);
    }

    const abandonedCarts: AbandonedCartData[] = [];

    for (const [userId, items] of cartsByUser) {
      if (liveOrderUserIds.has(userId)) continue;
      try {
        const user = await prisma.users.findUnique({
          where: { id: userId },
          select: {
            id: true,
            email: true,
            name: true
          }
        });

        if (!user || !user.email) continue;

        const cartItems = items.map(item => ({
          id: item.product.id,
          name: item.product.title,
          price: parseFloat((item.product.sale_price || item.product.regular_price).toString()),
          quantity: item.quantity,
          image: item.product.images?.[0]?.url || null
        }));

        const totalAmount = cartItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
        const lastUpdated = items.reduce((latest, item) => 
          item.updatedAt > latest ? item.updatedAt : latest, items[0].updatedAt
        );

        abandonedCarts.push({
          userId: user.id,
          userEmail: user.email,
          userName: user.name || 'Valued Customer',
          cartItems,
          totalAmount,
          lastUpdated
        });
      } catch (error) {
        console.error(`Error processing user ${userId}:`, error);
        continue;
      }
    }

    return abandonedCarts;
  } catch (error) {
    console.error('Error getting abandoned carts:', error);
    throw error;
  }
};


export type AbandonedCartEmailResult = {
  /** The email went out. False only when the buyer has opted out. */
  sent: boolean;
  /**
   * The send was recorded on the cart. Only meaningful when `sent`: without the
   * stamp `emailSentAt` does not move, so the next window can send the same
   * buyer a second reminder, and the count the recovery figures add up misses
   * this one. The caller is told, because the caller is the person who asked
   * for the send and the response is the only place this shows.
   */
  stampRecorded: boolean;
};

export const sendAbandonedCartEmail = async (
  cartData: AbandonedCartData,
): Promise<AbandonedCartEmailResult> => {
  try {
    if (await hasOptedOut(cartData.userId)) {
      console.log(`Skipping user ${cartData.userId} - opted out of cart emails`);
      return { sent: false, stampRecorded: false };
    }

    const cartUrl = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/cart`;
    const unsubscribeUrl = unsubscribeUrlFor(cartData.userId);

    const sent = await sendEmail(
      cartData.userEmail,
      "Don't forget your cart! Complete your purchase now 🛒",
      'abandoned-cart',
      {
        userName: cartData.userName,
        cartItems: cartData.cartItems,
        totalAmount: cartData.totalAmount,
        cartUrl,
        unsubscribeUrl
      }
    );

    if (!sent) {
      throw new Error(`abandoned cart email to ${cartData.userEmail} was not sent`);
    }
    const stampRecorded = await updateAbandonedCartEmailSent(cartData.userId);
    return { sent: true, stampRecorded };
  } catch (error) {
    console.error('Error sending abandoned cart email:', error);
    throw error;
  }
};


const updateAbandonedCartEmailSent = async (userId: string): Promise<boolean> => {
  try {
    await prisma.abandoned_carts.upsert({
      where: { userId },
      update: {
        emailSentAt: new Date(),
        // The stamp ends the claim, so the row is free for the next window.
        emailLeaseUntil: null,
        emailCount: {
          increment: 1
        }
      },
      create: {
        userId,
        emailSentAt: new Date(),
        emailCount: 1
      }
    });
    return true;
  } catch (error) {
    // The email is already out; what failed is the record of it. This used to
    // return void, so the caller could not tell the difference between a stamp
    // that landed and one that did not, and the admin who triggered the send
    // read "sent successfully" either way.
    console.error(
      `Abandoned cart email to user ${userId} was sent, but the record of it could not be written, so it may be sent again:`,
      error,
    );
    return false;
  }
};



export const hasOptedOut = async (userId: string): Promise<boolean> => {
  const record = await prisma.abandoned_carts.findUnique({
    where: { userId },
    select: { emailOptOut: true },
  });
  return Boolean(record?.emailOptOut);
};

export const optOutOfCartEmails = async (userId: string) => {
  await prisma.abandoned_carts.upsert({
    where: { userId },
    update: { emailOptOut: true },
    create: { userId, emailOptOut: true },
  });
};

// Forget the reminder history. A row that carries an opt-out is kept.
export const removeAbandonedCartRecord = async (userId: string) => {
  await prisma.abandoned_carts.deleteMany({
    where: { userId, emailOptOut: false },
  });
  await prisma.abandoned_carts.updateMany({
    where: { userId, emailOptOut: true },
    data: { emailSentAt: null, emailCount: 0 },
  });
};

// The claim a reminder sweep takes on one cart before it sends.
//
// The cron lock cannot carry this: acquireCronLock fails open (a Redis command
// timeout makes it return true), the sweep does not rely on node-cron's overlap
// setting either (scheduleJob turns noOverlap on by default, but that only skips
// a tick inside one process, and a second replica runs its own copy), and
// several lock TTLs are shorter than the gap between their own ticks, so two
// copies of the same sweep are normal rather than exceptional. A write that only
// one copy can win is what keeps the buyer from being told twice.
export const claimAbandonedCartEmail = async (userId: string, now = new Date()): Promise<Date | null> => {
  // The claim is a write on the cart record, so the record has to exist first.
  // This creates it without a stamp; it is the same upsert trackAbandonedCart
  // does, and it does not touch a row that is already there.
  await prisma.abandoned_carts.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });

  const lease = new Date(now.getTime() + CART_EMAIL_LEASE_MS);
  const claimed = await prisma.abandoned_carts.updateMany({
    where: claimableCartWhere(userId, now),
    data: { emailLeaseUntil: lease },
  });

  // The lease is returned, not just a boolean: the release has to name the lease
  // it set, so it cannot clear one another run took in the meantime.
  return claimed.count === 1 ? lease : null;
};

// A send that failed gives the row back, so the next sweep tries again instead
// of waiting out the lease. It clears the lease only: nothing was stamped.
//
// The where names the lease this run set. Matching on the userId alone would let
// a send that outlived its lease clear the claim of the run that took the row
// after it, and a third run could then claim and send: the duplicate this claim
// exists to prevent, produced by the release itself.
export const releaseAbandonedCartClaim = async (userId: string, lease: Date): Promise<void> => {
  await prisma.abandoned_carts.updateMany({
    where: { userId, emailLeaseUntil: lease },
    data: { emailLeaseUntil: null },
  });
};

export interface AbandonedCartRunDeps {
  fetchCarts?: () => Promise<AbandonedCartData[]>;
  claim?: (userId: string) => Promise<Date | null>;
  release?: (userId: string, lease: Date) => Promise<void>;
  send?: (cart: AbandonedCartData) => Promise<void>;
}

export const processAbandonedCarts = async (
  deps: AbandonedCartRunDeps = {}
): Promise<{ sent: number; errors: number }> => {
  const fetchCarts = deps.fetchCarts ?? (() => getAbandonedCarts(24));
  const claim = deps.claim ?? ((userId: string) => claimAbandonedCartEmail(userId));
  const release = deps.release ?? releaseAbandonedCartClaim;
  const send = deps.send ?? sendAbandonedCartEmail;

  try {
    console.log('Starting abandoned cart processing...');
    const abandonedCarts = await fetchCarts();
    console.log(`Found ${abandonedCarts.length} abandoned carts`);

    let sent = 0;
    let errors = 0;

    for (const cart of abandonedCarts) {
      try {
        // Claim before the send. The opt-out check and the 24-hour dedupe used to
        // be a read here, and two runs that both read "not mailed yet" both sent.
        // Both conditions now ride in the write that claims the row, so only one
        // run can win it and the other moves on.
        const lease = await claim(cart.userId);
        if (!lease) {
          console.log(`Skipping user ${cart.userId} - another run holds this cart or it was mailed in the last 24 hours`);
          continue;
        }

        try {
          await send(cart);
          sent++;
        } catch (error) {
          // Nothing was stamped, so hand the row back rather than leaving the
          // buyer to wait out the lease for a send that never happened.
          try {
            await release(cart.userId, lease);
          } catch (releaseError) {
            console.error(`Could not release the reminder claim for user ${cart.userId}:`, releaseError);
          }
          throw error;
        }

        await new Promise(resolve => setTimeout(resolve, 1000));
      } catch (error) {
        console.error(`Error processing cart for user ${cart.userId}:`, error);
        errors++;
      }
    }

    console.log(`Abandoned cart processing complete. Sent: ${sent}, Errors: ${errors}`);
    return { sent, errors };
  } catch (error) {
    console.error('Error in processAbandonedCarts:', error);
    throw error;
  }
};


export const trackAbandonedCart = async (userId: string, cartItems: any[]) => {
  try {
    if (!userId || !cartItems || cartItems.length === 0) return { success: false };

    await prisma.abandoned_carts.upsert({
      where: { userId },
      update: {},
      create: { userId },
    });

    return { success: true };
  } catch (error) {
    console.error('trackAbandonedCart error:', error);
    return { success: false };
  }
};

export const getAbandonedCartStats = async (hoursThreshold = 24) => {
  try {

    const abandonedCarts = await getAbandonedCarts(hoursThreshold);
    const totalValue = abandonedCarts.reduce((sum, cart) => {
      return sum + (cart.totalAmount || 0);
    }, 0);
    const emailStats = await prisma.abandoned_carts.aggregate({
      _sum: {
        emailCount: true
    }});

    const emailsSent = emailStats._sum.emailCount || 0;
    const totalCarts = abandonedCarts.length;
    // Recovered = a reminded user who placed a paid order after the last reminder.
    const remindedCarts = await prisma.abandoned_carts.findMany({
      where: { emailCount: { gt: 0 }, emailSentAt: { not: null } },
      select: { userId: true, emailSentAt: true },
    });
    let recoveredCarts = 0;
    if (remindedCarts.length > 0) {
      // Both types again: the recovery figure counts a buyer who paid after the reminder, and a
      // string-keyed order made a recovered cart read as one that never came back.
      const remindedUserIds = { in: remindedCarts.map((cart) => cart.userId) };
      const remindedStringKeyedIds = await stringKeyedOrderIdsFor(prisma, "userId", remindedUserIds);
      const paidOrders = await prisma.orders.findMany({
        where: withBothTypeScope({ status: "Paid" }, "userId", remindedUserIds, remindedStringKeyedIds),
        select: { userId: true, createdAt: true },
      });
      const latestPaidByUser = new Map<string, number>();
      for (const order of paidOrders) {
        const time = order.createdAt.getTime();
        if (time > (latestPaidByUser.get(order.userId) ?? 0)) {
          latestPaidByUser.set(order.userId, time);
        }
      }
      recoveredCarts = remindedCarts.filter(
        (cart) =>
          (latestPaidByUser.get(cart.userId) ?? 0) > cart.emailSentAt!.getTime(),
      ).length;
    }

    let recoveryRate;
    if (remindedCarts.length === 0) {
      recoveryRate = "N/A";
    } else {
      const rate = Math.round((recoveredCarts / remindedCarts.length) * 100);
      recoveryRate = `${rate}%`;
    }

    return {
      totalAbandonedCarts: totalCarts,
      totalAbandonedValue: totalValue,
      emailsSent,
      recoveryRate: `${recoveryRate}`
    };
  } catch (error) {
    console.error('Error getting abandoned cart stats:', error);
    throw error;
  }
};
