import { useQuery } from "@tanstack/react-query";

const BASE_URL = process.env.NEXT_PUBLIC_SERVER_URL || "http://localhost:8080";

const fetcher = async (url: string) => {
  const response = await fetch(url, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
    },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || "Failed to fetch data");
  }
  return response.json();
};

export interface RevenueData {
  id: string;
  color: string;
  data: { x: string; y: number }[];
}

export interface DeviceUsageData {
  id: string;
  label: string;
  value: number;
}

export interface WorldActivityData {
  lat: number;
  lng: number;
  orders: number;
  country: string;
}

export interface VisitorData {
  country: string;
  state: string;
  visitors: number;
  percentage: number;
}

export interface TopProduct {
  id: string;
  name: string;
  totalSold: number;
  revenue: number;
  rating: number;
  image?: string;
  category: string;
}

// What the top-selling endpoint answers: the five rows to list, and the shop's
// own totals over every product with a sale. The card prints those totals, so
// they cannot be a sum of the rows it happens to be showing.
export interface TopSellingResult {
  items: TopProduct[];
  totalRevenue: number;
  totalSold: number;
  productsWithSales: number;
  // The card names the refunds it subtracted and the gross it subtracted them
  // from, so both have to be on the type: reading them off a response that did not
  // declare them is a compile error waiting for the first typecheck. The server
  // always sends both, so they are required rather than optional.
  refundsTotal: number;
  grossRevenue: number;
  // Row 1366: the decided chargeback losses, which used to sit inside `refundsTotal`. Required
  // like the two above - the server sends it - and named beside the refunds rather than folded
  // back into them, because the bank took that money and the seller never refunded it.
  lossesTotal: number;
  // Row 827: true when an order behind the refunds figure carries a refund the
  // platform never attributed to an order, so the card says so instead of
  // presenting the figure as if it covered every refund.
  refundsUnattributed: boolean;
}

export interface ShopStatsData {
  totalProducts: number;
  activeListings: number;
  ordersToday: number;
  // What the card leads with: net revenue less the recorded fee, less the chargeback
  // losses a person recorded. It is not revenue - printing revenue as earnings named money
  // the platform had already kept (row 1820) - and it is the same figure the payments page
  // headlines, so the two screens cannot disagree about which number is the seller's money.
  earningsTotal?: number;
  // What passed through the shop before anything was given back or taken. The card shows it
  // as a supporting row labelled Sales, so the gross figure stays visible without being
  // mistaken for the seller's money.
  salesTotal?: number;
  // Revenue before the platform's cut: net of refunds and of recorded chargeback losses, and
  // the figure the per-row totals and the fee are computed against.
  totalRevenue: number;
  // The two halves of the deduction behind `earningsTotal`: what the recorded losses took out
  // of their own rows, and the part no row had anything left to absorb. Both are printed,
  // because a total whose deduction is smaller than the losses recorded is the kind of number
  // a person queries and nobody can explain from the screen.
  lossesDeductedTotal?: number;
  lossesExceedingEarningTotal?: number;
  // Rows with no earning to compute: a cash order, or a card order whose fee was never
  // recorded. Null is not zero, so the card counts them rather than summing around them.
  unpricedCount?: number;
  // What went back, so the revenue card can say why it is lower than the money
  // the shop took. Absent from an older server, which is why the card treats a
  // missing value as "no refunds to name" rather than as zero refunds.
  refundsTotal?: number;
  // The decided chargeback losses, apart from the refunds above (row 1366). Absent from an
  // older server, so a missing value reads as "no losses to name" rather than as zero.
  lossesTotal?: number;
  // The money in open chargebacks on this shop's orders. Reported beside the
  // revenue, never subtracted from it (row 840). Absent from an older server, so
  // the card treats a missing value as "nothing at risk to name".
  atRiskTotal?: number;
  // The part of the deduction above that came out of the seller's own connected
  // account rather than this wallet: a destination charge paid the seller at capture, so
  // the bank took that loss there and no ledger row here debits it, while the revenue
  // figure subtracts it all the same. Carried so the card can say why the figure is lower
  // than a balance that never moved. Absent from an older server, and a missing value is
  // "no such loss to name", not zero of them.
  connectedAccountLossTotal?: number;
  conversionRate: number;
  averageRating: number;
  // Why the storefront does not show this shop - the seller is blocked, not
  // verified, or the shop is deleted. Null (or absent, from an older server) when
  // the shop is visible. Sent with the counts so a zero can be explained on the
  // card instead of reading as lost listings.
  shopHiddenReason?: "blocked" | "unverified" | "deleted" | null;
}

export interface SystemStatsData {
  totalProducts: number;
  activeListings: number;
  ordersToday: number;
  totalRevenue: number;
  conversionRate: number;
}

export interface RecentOrdersData {
  id: string;
  customerName: string;
  total: number;
  status: string;
  createdAt: string;
  items: {
    name: string;
    quantity: number;
    price: number;
  }[];
}

export const QUERY_KEYS = {
  REVENUE: ["seller-dashboard", "revenue"] as const,
  DEVICE_USAGE: ["seller-dashboard", "device-usage"] as const,
  WORLD_ACTIVITY: ["seller-dashboard", "world-activity"] as const,
  RECENT_ORDERS: ["seller-dashboard", "recent-orders"] as const,
  SHOP_STATS: ["seller-dashboard", "shop-stats"] as const,
  SYSTEM_STATS: ["seller-dashboard", "system-stats"] as const,
  VISITOR_ANALYTICS: ["seller-dashboard", "visitor-analytics"] as const,
  TOP_SELLING_PRODUCTS: ["seller-dashboard", "top-selling-products"] as const,
};

export function useRevenueData(period: "7d" | "30d" | "90d" = "30d") {
  return useQuery<RevenueData[]>({
    queryKey: [...QUERY_KEYS.REVENUE, period],
    queryFn: () =>
      fetcher(`${BASE_URL}/seller/api/dashboard/revenue?period=${period}`),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

/**
 * The money chart's series: what moved in the seller's balance, by the day it moved.
 *
 * A separate query from the revenue chart because it is a separate base. The revenue chart
 * answers what the shop sold by the day it sold it; this answers what moved, by the day it
 * moved - and a loss decided today on an order placed forty days ago belongs to today here
 * and to forty days ago there.
 */
export function useMoneyData(period: "7d" | "30d" | "90d" = "30d") {
  return useQuery<RevenueData[]>({
    queryKey: [...QUERY_KEYS.REVENUE, "money", period],
    queryFn: () =>
      fetcher(`${BASE_URL}/seller/api/dashboard/revenue?period=${period}&series=money`),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useDeviceUsage() {
  return useQuery<DeviceUsageData[]>({
    queryKey: QUERY_KEYS.DEVICE_USAGE,
    queryFn: () => fetcher(`${BASE_URL}/seller/api/dashboard/device-usage`),
    staleTime: 10 * 60 * 1000,
    refetchInterval: 15 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useWorldMapActivity() {
  return useQuery<WorldActivityData[]>({
    queryKey: QUERY_KEYS.WORLD_ACTIVITY,
    queryFn: () => fetcher(`${BASE_URL}/seller/api/dashboard/world-activity`),
    staleTime: 15 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useVisitorAnalytics() {
  return useQuery<VisitorData[]>({
    queryKey: QUERY_KEYS.VISITOR_ANALYTICS,
    queryFn: () =>
      fetcher(`${BASE_URL}/seller/api/dashboard/visitor-analytics`),
    staleTime: 10 * 60 * 1000,
    refetchInterval: 15 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useTopSellingProducts() {
  return useQuery<TopSellingResult>({
    queryKey: QUERY_KEYS.TOP_SELLING_PRODUCTS,
    queryFn: () =>
      fetcher(`${BASE_URL}/seller/api/dashboard/top-selling-products`),
    staleTime: 5 * 60 * 1000,
    refetchInterval: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useRecentOrders(limit = 5) {
  return useQuery<RecentOrdersData[]>({
    queryKey: [...QUERY_KEYS.RECENT_ORDERS, limit],
    queryFn: () =>
      fetcher(`${BASE_URL}/seller/api/dashboard/recent-orders?limit=${limit}`),
    staleTime: 2 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useShopStats() {
  return useQuery<ShopStatsData>({
    queryKey: QUERY_KEYS.SHOP_STATS,
    queryFn: () => fetcher(`${BASE_URL}/seller/api/dashboard/shop-stats`),
    staleTime: 2 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export function useSystemStats() {
  return useQuery<ShopStatsData>({
    queryKey: QUERY_KEYS.SHOP_STATS,
    queryFn: () => fetcher(`${BASE_URL}/seller/api/dashboard/shop-stats`),
    staleTime: 1 * 60 * 1000,
    refetchInterval: 2 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}

export interface AbandonmentProductStat {
  productId: string;
  productTitle: string;
  paidCount: number;
  abandonedCount: number;
  conversionRate: number;
  revenueEarned: number;
  revenueLost: number;
}

export interface SellerAbandonmentData {
  shopId: string;
  totalRevenueEarned: number;
  totalRevenueLost: number;
  overallConversionRate: number;
  // Every checkout that started, and what became of it. The rate above is over
  // `started`, not over completed plus abandoned (row 410).
  checkoutFunnel?: {
    started: number;
    completed: number;
    abandoned: number;
    awaitingPayment: number;
    cancelled?: number;
    conversionRate: number;
  };
  products: AbandonmentProductStat[];
}

export const useSellerAbandonmentAnalytics = () => {
  return useQuery<SellerAbandonmentData>({
    queryKey: ["seller-abandonment-analytics"],
    queryFn: () => fetcher(`${BASE_URL}/order/api/analytics/seller-abandonment`),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
};
