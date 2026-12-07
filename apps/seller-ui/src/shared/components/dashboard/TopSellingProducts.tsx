"use client";
import {
  TrendingUp,
  Package,
  DollarSign,
  Star,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { motion } from "framer-motion";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/Card";
import { Skeleton } from "./ui/Skeleton";
import { useTopSellingProducts } from "../../../hooks/useDashboardData";
import { Button } from "./ui/Button";
import { formatEgp } from "@packages/utils/currency";

// Every figure on this card is money over paid orders, net of refunds. Zeyad
// settled that basis on 7 Dec: net. A refunded order keeps `Paid`
// (packages/utils/order-status.ts), so the server subtracts what went back and
// answers `refundsTotal` with the part it took out.
//
// The label names no refund amount. On this card the refund is spread across the
// order's lines rather than measured on each of them, so a currency figure beside
// a per-product number reads as measured when it is an allocation; the words
// "allocated by line value" say what the number is, and a reader who wants the
// exact refund can open the order. When nothing went back the label says only
// "paid orders": naming a refund of zero would be its own claim about money that
// never moved.
//
// The basis is named at four places on the card from one expression (row 270),
// so the header, the stat tile, the caption over the rows and the best-seller
// figure cannot end up describing the same number two ways.
const basisFor = (refundsTotal: number) =>
  refundsTotal > 0
    ? "paid orders, net of refunds allocated by line value"
    : "paid orders";

// The per-product figures are the one place on this card where a number is not
// measured: a refund is recorded against the order and nowhere on the line, so
// each line's share of it is allocated by value (see the server's kept fraction).
// On a multi-line order where one item was refunded in full, pro rata docks the
// other items for a refund that was not theirs. That is defensible accounting and
// it is not defensible as a silent claim, so the basis above says the words
// "allocated by line value" rather than printing a refund figure: a currency
// amount beside an allocated line reads as measured, and this one is not.

interface TopProduct {
  id: string;
  name: string;
  totalSold: number;
  revenue: number;
  rating: number;
  image?: string;
  category: string;
}

export default function TopSellingProducts() {
  const { data, isLoading, error, refetch } = useTopSellingProducts();

  if (isLoading) {
    return (
      <Card className="h-full">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div className="space-y-2">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-4 w-48" />
            </div>
            <Skeleton className="h-8 w-8 rounded" />
          </div>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="flex items-center space-x-4">
                <Skeleton className="h-12 w-12 rounded-lg" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
                <div className="text-right space-y-1">
                  <Skeleton className="h-4 w-16" />
                  <Skeleton className="h-3 w-12" />
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="h-full">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-red-600">
                <Package className="h-5 w-5" />
                Top Selling Products
              </CardTitle>
            </div>
            <Button
              onClick={() => refetch()}
              variant="outline"
              size="sm"
              className="flex items-center gap-2"
            >
              <RefreshCw className="h-4 w-4" />
              Retry
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center h-32">
            <div className="text-center">
              <AlertCircle className="h-12 w-12 text-red-400 mx-auto mb-3" />
              <p className="text-gray-500 mb-2">
                Failed to load top selling products
              </p>
              <p className="text-sm text-gray-400">
                {error instanceof Error ? error.message : "An error occurred"}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  // The totals are the server's, over every product in the shop with a sale.
  // Reducing the five rows below printed a fraction of the shop's revenue under a
  // card that says "Total".
  const items = data?.items ?? [];
  const totalRevenue = data?.totalRevenue ?? 0;
  const totalSold = data?.totalSold ?? 0;
  const refundsTotal = data?.refundsTotal ?? 0;
  // An older server answers only the net figure; then there is no gross to name and
  // the refunds line is not printed, rather than printing "before refunds" of a
  // number we do not have.
  const grossRevenue = data?.grossRevenue ?? totalRevenue + refundsTotal;
  const basis = basisFor(refundsTotal);

  return (
    <Card className="h-full hover:shadow-lg transition-shadow duration-200">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Package className="h-5 w-5 text-orange-600" />
              Top Selling Products
            </CardTitle>
            <p className="text-sm text-gray-600">
              Best performing products • Total revenue ({basis}):{" "}
              {formatEgp(totalRevenue)}
            </p>
          </div>
          <div className="flex items-center gap-1 text-sm text-orange-600">
            <TrendingUp className="h-4 w-4" />
            <span className="font-medium">
              {totalSold.toLocaleString()} sold
            </span>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
            <div className="bg-gradient-to-r from-orange-50 to-red-50 p-4 rounded-lg">
              <div className="flex items-center gap-2 mb-2">
                <DollarSign className="h-4 w-4 text-orange-600" />
                <span className="text-sm font-medium text-orange-900">
                  Total revenue ({basis})
                </span>
              </div>
              <div className="text-xl font-bold text-orange-900">
                {formatEgp(totalRevenue)}
              </div>
            </div>
            <div className="bg-gradient-to-r from-green-50 to-emerald-50 p-4 rounded-lg">
              <div className="flex items-center gap-2 mb-2">
                <Package className="h-4 w-4 text-green-600" />
                <span className="text-sm font-medium text-green-900">
                  Units Sold
                </span>
              </div>
              <div className="text-xl font-bold text-green-900">
                {totalSold.toLocaleString()}
              </div>
            </div>
          </div>

          <div className="space-y-3">
            <h4 className="font-medium text-gray-900">Top 5 Products</h4>
            {/* The rows print money over the same gross set the totals do, and a
                label on the totals does not travel down to them. The words are
                the totals' words on purpose: one card, one phrase for one basis
                (row 293). */}
            <p className="text-sm text-gray-500">
              Revenue per product: {basis}.
            </p>
            {/* The other revenue figure on this dashboard, and why it is bigger.
                Without this the seller reads 98,500 here and 125,000 on the Total
                Revenue card and cannot tell a refund from a scope difference from a
                bug (row 721). This card sums product lines; that card sums order
                totals, which carry shippingFee and are net of discountAmount. Both
                are net of refunds, so the difference is shipping and discounts. */}
            <p className="text-sm text-gray-500">
              This counts what the goods sold for, at line price &times; quantity,
              before shipping and before any order discount
              {refundsTotal > 0
                ? ` (${formatEgp(grossRevenue)} before ${formatEgp(refundsTotal)} went back)`
                : ""}
              . The dashboard&apos;s Total Revenue counts what buyers were charged, so
              it is higher by the shipping and the discounts
              {refundsTotal > 0 ? ", and both are after refunds" : ""}.
            </p>
            {items.map((product: TopProduct, index: number) => (
              <motion.div
                key={product.id}
                className="flex items-center space-x-4 p-4 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors"
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: index * 0.1 }}
              >
                <div className="flex-shrink-0">
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center text-white font-bold text-sm ${
                      index === 0
                        ? "bg-yellow-500"
                        : index === 1
                        ? "bg-gray-400"
                        : index === 2
                        ? "bg-orange-600"
                        : "bg-gray-300"
                    }`}
                  >
                    {index + 1}
                  </div>
                </div>


                <div className="flex-shrink-0">
                  <div className="w-12 h-12 bg-gradient-to-br from-orange-100 to-red-100 rounded-lg flex items-center justify-center">
                    {product.image ? (
                      <img
                        src={product.image}
                        alt={product.name}
                        className="w-10 h-10 object-cover rounded"
                      />
                    ) : (
                      <Package className="h-6 w-6 text-orange-600" />
                    )}
                  </div>
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <h5 className="font-medium text-gray-900 truncate">
                      {product.name}
                    </h5>
                    <div className="flex items-center gap-1">
                      <Star className="h-3 w-3 text-yellow-400 fill-current" />
                      <span className="text-xs text-gray-600">
                        {product.rating}
                      </span>
                    </div>
                  </div>
                  <p className="text-sm text-gray-500 truncate">
                    {product.category}
                  </p>
                </div>

                <div className="text-right hidden sm:block">
                  <div className="font-medium text-gray-900">
                    {product.totalSold.toLocaleString()}
                  </div>
                  <div className="text-sm text-gray-500">sold</div>
                  <div className="text-sm font-medium text-green-600">
                    {formatEgp(product.revenue)}
                  </div>
                </div>

                <div className="text-right sm:hidden">
                  <div className="font-medium text-gray-900 text-sm">
                    {product.totalSold.toLocaleString()} sold
                  </div>
                  <div className="text-sm font-medium text-green-600">
                    {formatEgp(product.revenue)}
                  </div>
                </div>
              </motion.div>
            ))}
          </div>

          {items.length > 0 && (
            <div className="mt-6 p-4 bg-blue-50 rounded-lg">
              <div className="flex items-center justify-between">
                <div>
                  <h5 className="font-medium text-blue-900">Performance</h5>
                  <p className="text-sm text-blue-600">
                    Top product: {items[0].name}
                  </p>
                </div>
                <div className="text-right">
                  <div className="text-lg font-bold text-blue-900">
                    {formatEgp(items[0].revenue)}
                  </div>
                  <div className="text-sm text-blue-600">
                    Best seller revenue ({basis})
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
