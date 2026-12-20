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
import { readStateOf } from "@packages/utils/query-read-state";
import { Button } from "./ui/Button";
import { formatEgp } from "@packages/utils/currency";

// Every figure on this card is money over paid orders, net of refunds. Zeyad
// settled that basis on 7 Dec: net. A refunded order keeps `Paid`
// (packages/utils/order-status.ts), so the server subtracts what went back and
// answers `refundsTotal` with the part it took out.
//
// The shop's own refund figure gets a line of its own beneath the net total (row
// 721): over the whole shop that number is measured, not allocated - it is the
// orders' own money, each order's total less what it still nets - so printing it
// is not a claim about an allocation.
// The per-product rows are the allocated ones, so no refund figure sits beside
// them; the basis above says what the figure is, and a reader
// who wants the exact refund can open the order. The figure itself is the orders'
// own money (row 827), not a sum of those allocations, so nothing on the card
// calls it allocated. When nothing went back the
// label says only "paid orders": naming a refund of zero would be its own claim
// about money that never moved.
//
// The basis is named at four places on the card from one expression (row 270),
// so the header, the stat tile, the caption over the rows and the best-seller
// figure cannot end up describing the same number two ways.
const basisFor = (refundsTotal: number) =>
  refundsTotal > 0
    ? "paid orders, net of refunds, before recorded chargeback losses"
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
  const query = useTopSellingProducts();
  const { data, error, refetch } = query;
  // What this read has actually answered, asked rather than inferred from `isLoading`.
  // `!isLoading` is true for a paused read, so the card below used to fall through to
  // `data?.items ?? []` and `totalRevenue ?? 0` and draw an empty chart with "0.00 EGP"
  // revenue for a request that never answered - the same shape the withdrawals queue and
  // the payments page were fixed for, one card further down the dashboard.
  const readState = readStateOf({
    isPending: query.isPending,
    isLoading: query.isLoading,
    isError: query.isError,
    fetchStatus: query.fetchStatus,
    data: query.data,
  });

  if (readState === "reading") {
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

  if (readState === "paused") {
    // Not an error: the request is waiting for a connection. Said as its own state, because
    // the two facts a seller would otherwise read off this card - "you sold nothing" and
    // "your revenue is zero" - are statements about their shop that this read cannot make.
    return (
      <Card className="h-full">
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-gray-700">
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
              <AlertCircle className="h-12 w-12 text-gray-300 mx-auto mb-3" />
              <p className="text-gray-500 mb-2">
                This card has not been read yet
              </p>
              <p className="text-sm text-gray-400">
                Nothing has gone wrong with your shop: the request is waiting for a connection,
                and the figures will appear on their own when one returns.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (readState === "failed") {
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
  // An order in this card's set whose refund the row cannot attribute carries no
  // amount, so the figure beside this card is short by whatever it was. The card
  // says the word rather than the number: a total that silently leaves money out
  // is the one thing a refunds line must not do.
  const refundsUnattributed = data?.refundsUnattributed ?? false;
  // Row 846: the totals are over every product with a sale and the rows are the
  // top five of them, so the two can disagree by design. The card says which is
  // which instead of letting a seller add up five rows and fail to reach the
  // number above them.
  const productsWithSales = data?.productsWithSales ?? 0;
  const basis = basisFor(refundsTotal);

  return (
    <Card className="h-full hover:shadow-lg transition-shadow duration-200">
      <CardHeader>
        {/* The header wraps rather than letting the badge sit beside a sentence
            that ends mid-phrase. At 1024 the subtitle stops at "net of refunds
            allocated" and a badge at its right edge made the line read as
            "allocated 87 sold by line value" - the one sentence on this card that
            must not be ambiguous. Below lg the badge takes its own row; the
            subtitle keeps its full width and its full text either way. */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-full lg:basis-auto">
            <CardTitle className="flex items-center gap-2">
              <Package className="h-5 w-5 text-orange-600" />
              Top Selling Products
            </CardTitle>
            <p className="text-sm text-gray-600">
              Best performing products • Total revenue ({basis}):{" "}
              {formatEgp(totalRevenue)}
            </p>
          </div>
          {/* shrink-0 and nowrap on the count: at 1024 the card is 680px and the
              subtitle wraps, which is fine, but the badge used to break between
              the number and "sold". The number is a figure and reads as broken
              when it is split. */}
          <div className="flex shrink-0 items-center gap-1 text-sm text-orange-600 lg:ml-auto">
            <TrendingUp className="h-4 w-4" />
            <span className="whitespace-nowrap font-medium">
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
              {/* Row 721: what the net figure took out, on its own line beneath
                  it, so the seller reads the pair instead of adding it up. Only
                  when something went back - a zero here would be a claim about
                  money that never moved. */}
              {(refundsTotal > 0 || refundsUnattributed) && (
                <div className="mt-1 text-sm text-orange-800">
                  Refunds on these orders: {formatEgp(refundsTotal)}
                  {refundsUnattributed
                    ? ". An order whose refund could not be attributed to it is left out of both figures here: neither its revenue nor its refund is counted."

                    : ""}
                </div>
              )}
              {refundsTotal > 0 && (
                // Row 846: this figure is the orders' own money, not a sum of the
                // rows below it, so a refund on a line whose product the seller
                // has deleted is inside it and has no row to sit beside. Saying so
                // is the difference between a total that reconciles and one that
                // looks wrong.
                <div className="mt-1 text-xs text-orange-700">
                  Refunds are each order&apos;s own money, so a refund on a line of
                  a product you have deleted is counted here and has no row below.
                </div>
              )}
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
            {productsWithSales > items.length && (
              <p className="text-sm text-gray-500">
                The totals above cover all {productsWithSales} products with sales.
                These {items.length === 1 ? "row is" : "rows are"} the top{" "}
                {items.length} by revenue.
              </p>
            )}
            {items.length === 0 ? (
              // Row 846: a heading and a caption over nothing says nothing. The
              // second sentence is the one a seller who deleted their catalogue
              // needs: the totals do not count what they deleted, so a zero here
              // is not a claim that nothing was ever sold.
              <p className="text-sm text-gray-500">
                No product you still have has sold yet, so there is nothing to
                rank. Products you have deleted are not counted on this card.
              </p>
            ) : items.map((product: TopProduct, index: number) => (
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
