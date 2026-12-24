import React from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "./ui/Card";
import { Badge } from "./ui/Badge";
import { Skeleton } from "./ui/Skeleton";
import { useRecentOrders } from "../../../hooks/useDashboardData";
import { formatEgp } from "@/utils/format-currency";
import {
  ShoppingCart,
  ExternalLink,
  Eye,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import Link from "next/link";
import { Button } from "./ui/Button";
import { formatDay } from "@packages/utils/date";
import { orderReferenceOf } from "@packages/utils/order-number";
// The colour of the word, decided once from the modules that own the vocabulary: the chip prints
// the fold's word now, and the fold can say "Refund issued" or "Delivered", which the five-word
// switch below used to colour as though nobody had thought about them.
import { statusVariantOf } from "@packages/utils/order-status-variant";

/** What the chip prints: the server's fold, or `Unknown` when it did not travel. */
const orderStatusLabel = (order: { statusLabel?: string | null }): string =>
  order.statusLabel && String(order.statusLabel).trim() ? String(order.statusLabel) : "Unknown";

const RecentOrdersTable: React.FC = () => {
  const { data, isLoading, error, refetch } = useRecentOrders();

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
          <div className="space-y-3">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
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
                <ShoppingCart className="h-5 w-5" />
                Recent Orders
              </CardTitle>
              <CardDescription>Failed to load orders data</CardDescription>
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
              <AlertCircle className="h-8 w-8 text-red-400 mx-auto mb-2" />
              <p className="text-gray-500">Unable to load orders data</p>
              <p className="text-sm text-gray-400">
                {error instanceof Error ? error.message : "An error occurred"}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  const orders = data?.orders || [];

  return (
    <Card className="h-full hover:shadow-lg transition-shadow duration-200">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <ShoppingCart className="h-5 w-5 text-blue-600" />
              Recent Orders
            </CardTitle>
            <CardDescription>
              Latest {orders.length} transactions
            </CardDescription>
          </div>
          {/* `/orders` is user-ui's route: the admin console serves its orders list at
              `/dashboard/orders`, and the link pointed at the sibling app's path, which this app has
              no page for. It only 404ed once the browser suite ran a production build - a dev server
              resolved it quietly - so the destination is named in full here. */}
          <Link href="/dashboard/orders" className="text-blue-600 hover:text-blue-800 flex items-center gap-1 text-sm font-medium transition-colors">
            View all
            <ExternalLink className="h-4 w-4" />
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        {/* Desktop Table */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-gray-200">
                <th className="text-left py-3 px-4 font-medium text-gray-700 text-sm">
                  Order ID
                </th>
                <th className="text-left py-3 px-4 font-medium text-gray-700 text-sm">
                  Customer
                </th>
                <th className="text-left py-3 px-4 font-medium text-gray-700 text-sm">
                  Amount
                </th>
                <th className="text-left py-3 px-4 font-medium text-gray-700 text-sm">
                  Status
                </th>
                <th className="text-left py-3 px-4 font-medium text-gray-700 text-sm">
                  Date
                </th>
                <th className="text-left py-3 px-4 font-medium text-gray-700 text-sm">
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.length === 0 ? (
                <tr>
                  <td colSpan={6} className="text-center py-8 text-gray-500">
                    No recent orders found
                  </td>
                </tr>
              ) : (
                orders.map((order:any) => (
                  <tr
                    key={order.id}
                    className="border-b border-gray-100 hover:bg-gray-50"
                  >
                    <td className="py-3 px-4 text-sm font-medium text-gray-900">
                      {/* The number, or the fragment for a row written before the numbers
                          existed: the same helper the order page and the orders list use. */}
                      {orderReferenceOf(order)}
                    </td>
                    <td className="py-3 px-4 text-sm text-gray-700">
                      <span>{order.user?.name || 'Unknown Customer'}</span>
                    </td>
                    <td className="py-3 px-4 text-sm font-medium text-gray-900">
                      {formatEgp(order.total)}
                    </td>
                    <td className="py-3 px-4">
                      {/* The fold, not the column: this badge printed `order.status`, so an
                          order whose column was behind read one way here and another way on the
                          orders list a click away. `statusLabel` is the server's one-word form of
                          the fold, and it is `Unknown` when the fold cannot answer - never the
                          column, because a fallback would hide the defect in the rows that are
                          already broken. */}
                      <Badge variant={statusVariantOf(orderStatusLabel(order))}>
                        {orderStatusLabel(order)}
                      </Badge>
                    </td>
                    <td className="py-3 px-4 text-sm text-gray-600">
                      {formatDay(order.createdAt)}
                    </td>
                    <td className="py-3 px-4">
                      {order.items?.[0]?.product?.slug ? (
                        <Link
                          href={`${process.env.NEXT_PUBLIC_USER_UI_LINK}/product/${order.items[0].product.slug}`}
                          className="text-blue-600 hover:text-blue-800 flex items-center gap-1 text-sm transition-colors"
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <Eye className="h-4 w-4" />
                          View Product
                        </Link>
                      ) : (
                        <span className="text-gray-400 text-sm">No product</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Cards */}
        <div className="md:hidden space-y-3">
          {orders.length === 0 ? (
            <div className="text-center py-8 text-gray-500">
              No recent orders found
            </div>
          ) : (
            orders.map((order: any) => (
              <div
                key={order.id}
                className="bg-gray-50 rounded-lg p-4 border border-gray-200"
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-gray-900">
                      {orderReferenceOf(order)}
                    </span>
                    <Badge variant={statusVariantOf(orderStatusLabel(order))} size="sm">
                      {orderStatusLabel(order)}
                    </Badge>
                  </div>
                  <span className="text-sm font-medium text-gray-900">
                    {formatEgp(order.total)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <div className="text-sm text-gray-600">
                    <p className="mb-1">{order.user?.name || "Unknown Customer"}</p>
                    <p>{formatDay(order.createdAt)}</p>
                  </div>
                  {order.items?.[0]?.product?.slug ? (
                    <Link
                      href={`${process.env.NEXT_PUBLIC_USER_UI_LINK}/product/${order.items[0].product.slug}`}
                      className="text-blue-600 hover:text-blue-800 flex items-center gap-1 text-sm transition-colors"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <Eye className="h-4 w-4" />
                      View
                    </Link>
                  ) : (
                    <span className="text-gray-400 text-sm">No product</span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </CardContent>
    </Card>
  );
};

export default RecentOrdersTable;
