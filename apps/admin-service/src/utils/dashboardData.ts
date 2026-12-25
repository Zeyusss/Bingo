import prisma from "@packages/libs/prisma";
import os from "os";
import { statfsSync } from "fs";
import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import {
  netSaleOrderWhere,
  saleOrderWhere,
  revenueOf,
} from "@packages/utils/order-status";
import { moneyStateOfStoredRow } from "@packages/utils/order-state";
import { readPaymentDrifts, withPaymentDrift } from "@packages/utils/payment-drift";
import { businessDayWhere, businessMonthsIn } from "@packages/utils/day-window";
import { visibleShopIds } from "@packages/libs/mongo/shop-visibility";
import { notDeletedRequired } from "@packages/libs/mongo/unset";
import { splitPercentages } from "@packages/utils/percent-split";


const COUNTRY_COORDS: Record<string, { lat: number; lng: number }> = {
  USA: { lat: 37.7749, lng: -122.4194 },
  Egypt: { lat: 30.0444, lng: 31.2357 },
  UK: { lat: 51.5074, lng: -0.1278 },
  Germany: { lat: 52.52, lng: 13.405 },
  Canada: { lat: 45.4215, lng: -75.6997 },
};

export async function fetchRevenueData() {
  // The business's months, not the server's: the columns used to be UTC calendar
  // months, so a sale at 00:30 in Cairo on the 1st was plotted in the previous
  // month (the seller chart's defect, one size up).
  const months = businessMonthsIn(6);

  const data = await Promise.all(
    months.map(async (m) => {
      const orders = await prisma.orders.findMany({
        where: {
          createdAt: {
            gte: m.start,
            lte: m.end,
          },
          // Money, so the net predicate: a refunded order keeps `Paid` and the
          // chart used to count what had been handed back.
          ...netSaleOrderWhere(),
        },
        select: {
          total: true,
          // The fold's snapshot: the figure below is priced from it as well as from the columns,
          // and a reader that did not select it would read "no snapshot" and price the row at full
          // value - the direction this change exists to stop.
          stateProjection: true,
          stateVersion: true,
          refundedMinor: true,
          refundSettledMinor: true,
          refundStatus: true,
          refundUnattributedAt: true,
          // The payment the drift is about: a refund nobody could place is one fact about one
          // payment, and the order column is only a copy of it while the writer still fans out.
          paymentIntentId: true,
        },
      });
      // Ask the payment as well as the order row, so a drift that exists only on the payment still
      // takes this order's revenue to zero instead of being counted as a sale.
      const drifts = await readPaymentDrifts(prisma);
      const total = withPaymentDrift(orders, drifts).reduce((sum, o) => sum + revenueOf(o, moneyStateOfStoredRow(o)), 0);
      return { x: m.label, y: total };
    })
  );

  return [
    {
      id: "revenue",
      color: "hsl(190, 80%, 60%)",
      data,
    },
  ];
}

export async function fetchDeviceUsage() {
  const analytics = await prisma.userAnalytics.findMany({
    select: { device: true },
  });
  const counts = { Phone: 0, Tablet: 0, Computer: 0 };
  for (const a of analytics) {
    if (!a.device) continue;
    if (/phone/i.test(a.device)) counts.Phone++;
    else if (/tablet/i.test(a.device)) counts.Tablet++;
    else if (/computer|desktop|laptop/i.test(a.device)) counts.Computer++;
  }
  // Row 690: the three shares are split together so they add up to 100. Rounding
  // each on its own printed 33 / 33 / 33 for three equal buckets - 99% of the
  // visits - because three independent roundings of one total need not meet it.
  // A total of 0 gives three zeros, not an invented 100.
  const [phone, tablet, computer] = splitPercentages([
    counts.Phone,
    counts.Tablet,
    counts.Computer,
  ]);
  return [
    { id: "Phone", label: "Phone", value: phone },
    { id: "Tablet", label: "Tablet", value: tablet },
    { id: "Computer", label: "Computer", value: computer },
  ];
}

export async function fetchWorldActivity() {
  const userAnalytics = await prisma.userAnalytics.findMany({
    select: { country: true },
  });
  const sellers = await prisma.sellers.findMany({ select: { country: true } });
  const countryMap: Record<string, { users: number; sellers: number }> = {};
  for (const a of userAnalytics) {
    if (!a.country) continue;
    const c = a.country.trim();
    if (!countryMap[c]) countryMap[c] = { users: 0, sellers: 0 };
    countryMap[c].users++;
  }
  for (const s of sellers) {
    if (!s.country) continue;
    const c = s.country.trim();
    if (!countryMap[c]) countryMap[c] = { users: 0, sellers: 0 };
    countryMap[c].sellers++;
  }
  return Object.entries(countryMap)
    .filter(([country]) => COUNTRY_COORDS[country])
    .map(([country, counts]) => ({
      lat: COUNTRY_COORDS[country].lat,
      lng: COUNTRY_COORDS[country].lng,
      users: counts.users,
      sellers: counts.sellers,
      country,
    }));
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);

/** Round trip to the database in ms, or null when it does not answer in 3 seconds. */
async function pingDatabase(): Promise<number | null> {
  const started = Date.now();
  try {
    await withTimeout((prisma as any).$runCommandRaw({ ping: 1 }), 3000);
    return Date.now() - started;
  } catch {
    return null;
  }
}

// Connecting to Kafka is slow, so the answer is reused for 30 seconds.
let kafkaCache: { at: number; health: string; lag: number } | null = null;

async function checkKafka(): Promise<{ health: string; lag: number }> {
  if (!kafkaEnabled) return { health: "disabled", lag: 0 };
  if (kafkaCache && Date.now() - kafkaCache.at < 30_000) return kafkaCache;
  const admin = kafka.admin();
  const started = Date.now();
  let result = { health: "critical", lag: 0 };
  try {
    await withTimeout(admin.connect(), 4000);
    await withTimeout(admin.describeCluster(), 4000);
    const ms = Date.now() - started;
    result = { health: ms > 2000 ? "warning" : "healthy", lag: ms };
  } catch {
    result = { health: "critical", lag: 0 };
  } finally {
    admin.disconnect().catch(() => {});
  }
  kafkaCache = { at: Date.now(), ...result };
  return result;
}

export async function fetchSystemStats() {
  const [totalUsers, activeShopIds, ordersToday, dbLatency] = await Promise.all([
    // Row 417: the users list shows non-deleted accounts by default (blocked
    // ones included, with a flag), so the card counts the same set and the two
    // agree. It used to be users.count() with no predicate, which added every
    // deleted account the platform has ever had.
    prisma.users.count({ where: { ...notDeletedRequired } }),
    // Row 411: "Active Sellers" counts the sellers a buyer can reach - verified,
    // not blocked, not deleted, shop not deleted - by asking the function the
    // storefront asks, so the card and the catalogue cannot disagree about who
    // is active. It used to be sellers.count() with no predicate: every seller
    // row that ever existed. A seller has at most one shop, so the number of
    // visible shops is the number of visible sellers.
    visibleShopIds(),
    prisma.orders.count({
      where: {
        // Cairo midnight to Cairo midnight (row 418). It used to be the server's
        // local day, so for the two hours between Cairo midnight and UTC midnight
        // the card counted yesterday and today's first orders were invisible.
        createdAt: businessDayWhere(),
        ...saleOrderWhere(),
      },
    }),
    pingDatabase(),
  ]);
  // One round trip, measured now, with the moment it was taken. There is no
  // history behind it: databaseReachable says whether the ping answered inside
  // its 3s timeout, and databaseLatencyMs is that round trip - null when it did
  // not answer, so a failure is not reported as a fast 0ms.
  return {
    totalUsers,
    activeSellers: activeShopIds.length,
    ordersToday,
    databaseReachable: dbLatency !== null,
    databaseLatencyMs: dbLatency,
    checkedAt: new Date().toISOString(),
    // Deprecated, kept for one release: an admin-ui build deployed before the
    // fields above reads these, and dropping them made a healthy database render
    // as "System Uptime 0% / API Latency 0ms" until that build shipped. Remove
    // once no deployed admin-ui reads them.
    uptime: dbLatency === null ? 0 : 100,
    apiLatency: dbLatency ?? 0,
  };
}

export async function fetchResourceMonitor() {
  const cpuLoad = os.loadavg()[0];
  const cpuCount = os.cpus().length;
  const cpu = Math.min(100, Math.round((cpuLoad / cpuCount) * 100));
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const memory = Math.round(((totalMem - freeMem) / totalMem) * 100);
  let disk = 0;
  try {
    const fsInfo = statfsSync(process.cwd());
    if (fsInfo.blocks > 0) {
      disk = Math.round(((fsInfo.blocks - fsInfo.bavail) / fsInfo.blocks) * 100);
    }
  } catch {
    disk = 0;
  }
  const { health: kafkaHealth, lag: kafkaLag } = await checkKafka();
  return {
    cpu,
    memory,
    disk,
    kafkaHealth,
    kafkaLag,
  };
}
