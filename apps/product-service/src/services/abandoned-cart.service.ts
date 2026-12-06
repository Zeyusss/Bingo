import { escapeRegex } from '@packages/libs/validation/escape-regex';
import prisma from '@packages/libs/prisma';
import { unsubscribeUrlFor } from '@packages/utils/unsubscribe-token';
import { sendEmail } from '@packages/mail';
import { withProductNotDeleted } from "@packages/libs/mongo/unset";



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
}: AbandonedCartPageOptions): Promise<{ carts: AbandonedCartData[]; totalItems: number }> => {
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
        where: { userId: { in: userIds }, updatedAt: { lt: thresholdDate } },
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
    return { carts: valuable.slice(start, start + limit), totalItems: valuable.length };
  }

  const totalItems = userEntries.length;
  const pageUserIds = userEntries.slice((page - 1) * limit, page * limit).map(([userId]) => userId);
  const carts = await loadCartsFor(pageUserIds);
  return { carts, totalItems };
};

export const getAbandonedCarts = async (hoursThreshold = 24): Promise<AbandonedCartData[]> => {
  try {
    const thresholdDate = new Date(Date.now() - hoursThreshold * 60 * 60 * 1000);

    // Only lines a buyer could still act on: a product that was deleted,
    // unpublished or sold out is not something to remind anyone about.
    const abandonedCartItems = await prisma.cart_items.findMany({
      where: {
        updatedAt: {
          lt: thresholdDate
        },
        product: withProductNotDeleted({
          status: "Active",
          stock: { gt: 0 },
        }),
      },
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

    // A buyer who already placed an order since they last touched the cart has
    // not abandoned anything.
    const cartUserIds = [...new Set(abandonedCartItems.map((item) => item.userId))];
    const liveOrderUserIds = new Set<string>();
    if (cartUserIds.length > 0) {
      const liveOrders = await prisma.orders.findMany({
        where: {
          userId: { in: cartUserIds },
          status: { in: ["Paid", "Pending"] },
          createdAt: { gte: thresholdDate },
        },
        select: { userId: true },
      });
      for (const order of liveOrders) liveOrderUserIds.add(order.userId);
    }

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


export const sendAbandonedCartEmail = async (cartData: AbandonedCartData): Promise<void> => {
  try {
    if (await hasOptedOut(cartData.userId)) {
      console.log(`Skipping user ${cartData.userId} - opted out of cart emails`);
      return;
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
    await updateAbandonedCartEmailSent(cartData.userId);
  } catch (error) {
    console.error('Error sending abandoned cart email:', error);
    throw error;
  }
};


const updateAbandonedCartEmailSent = async (userId: string): Promise<void> => {
  try {
    await prisma.abandoned_carts.upsert({
      where: { userId },
      update: {
        emailSentAt: new Date(),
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
  } catch (error) {
    console.error('Error updating abandoned cart email status:', error);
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

export const processAbandonedCarts = async (): Promise<{ sent: number; errors: number }> => {
  try {
    console.log('Starting abandoned cart processing...');
    const abandonedCarts = await getAbandonedCarts(24); 
    console.log(`Found ${abandonedCarts.length} abandoned carts`);

    let sent = 0;
    let errors = 0;

    for (const cart of abandonedCarts) {
      try {
        const existingRecord = await prisma.abandoned_carts.findUnique({
          where: { userId: cart.userId }
        });

        if (existingRecord?.emailOptOut) continue;

        if (existingRecord?.emailSentAt) {
          const hoursSinceLastEmail = (Date.now() - existingRecord.emailSentAt.getTime()) / (1000 * 60 * 60);
          if (hoursSinceLastEmail < 24) {
            console.log(`Skipping user ${cart.userId} - email sent ${hoursSinceLastEmail.toFixed(1)} hours ago`);
            continue;
          }
        }

        await sendAbandonedCartEmail(cart);
        sent++;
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
      const paidOrders = await prisma.orders.findMany({
        where: {
          userId: { in: remindedCarts.map((cart) => cart.userId) },
          status: "Paid",
        },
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
