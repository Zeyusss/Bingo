"use client";
import { useEffect, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { readStateIsStale, readStateOf } from "@packages/utils/query-read-state";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { orderReferenceOf } from "@packages/utils/order-number";
import { Button, Input, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";


import HelpModal, { HelpSection } from "../../shared/components/HelpModal";
import { CommissionRateCard } from "../../shared/components/CommissionRateCard";
import { WithdrawalMinimumCard } from "../../shared/components/WithdrawalMinimumCard";
import { PayoutDestinationHoldCard } from "../../shared/components/PayoutDestinationHoldCard";
import HelpButton from "../../shared/components/HelpButton";
import { formatEgp, orderStatusClass } from "@/utils/format-currency";
import { RefreshCw } from "lucide-react";
import { ORDER_STATUSES } from "@packages/utils/order-status";
import { clampPage } from "@packages/utils/list-page";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import { formatDay } from "@packages/utils/date";

type OrdersApiResponse = {
  orders: any[];
  currentPage: number;
  totalPages: number;
  // The server's count for the filter, not the count of the page on screen.
  total?: number;
};

const PaymentsPage = () => {
  const [showHelpModal, setShowHelpModal] = useState(false);
  const queryClient = useQueryClient();

  // Row 3879. #2673's message promises an admin "the Refresh control on the page, in their hands,
  // at the moment they choose it" as the reason its failed read is survivable, and this page had
  // no such control: the only path back was the console's ten-minute refetch. This is that
  // control, and it invalidates this page's own read rather than reloading the page - the point
  // is to retry the read that failed, not to lose the filter, the page and the scroll position.
  //
  // The key is written out rather than the `["admin-orders"]` root, because the Orders page reads
  // the same root with a different key: a refresh here must not throw away that page's cache.
  const refreshPayments = () =>
    queryClient.invalidateQueries({ queryKey: ["admin-orders", page, limit, statusFilter, searchTerm] });


  const helpSections: HelpSection[] = [
    {
      title: "Overview",
      content: "The Payments page provides comprehensive oversight of all financial transactions on your platform. Monitor payment status, track revenue, and manage payment-related issues with detailed transaction information.",
      subsections: [
        {
          title: "Payment Tracking",
          content: "Monitor all payments in real-time with status updates and transaction details"
        },
        {
          title: "Revenue Management",
          content: "Track payment amounts, fees, and net revenue across all transactions"
        },
        {
          title: "Financial Oversight",
          content: "Review payment patterns, identify issues, and ensure payment security"
        }
      ]
    },
    {
      title: "Payment Status Types",
      content: "Understanding different payment states:",
      subsections: [
        {
          title: "Paid",
          content: "Successfully completed payments with confirmed transactions"
        },
        {
          title: "Pending",
          content: "Payments awaiting processing or confirmation"
        },
        {
          title: "Failed",
          content: "Payments that were unsuccessful due to various reasons"
        },
        {
          title: "Refunded",
          content: "Payments that have been returned to customers"
        }
      ]
    },
    {
      title: "Search & Filtering",
      content: "Efficiently find and organize payments:",
      subsections: [
        {
          title: "Search Function",
          content: "Search by Order ID, shop name, buyer information, or transaction details"
        },
        {
          title: "Status Filtering",
          content: "Filter payments by status to focus on specific transaction types"
        },
        {
          title: "Date Range",
          content: "Filter payments by date ranges for financial reporting"
        }
      ]
    },
    {
      title: "Payment Information",
      content: "Key payment details displayed:",
      subsections: [
        {
          title: "Transaction Details",
          content: "Order ID, payment amount, fees, and net amounts"
        },
        {
          title: "Party Information",
          content: "Buyer details, seller information, and shop associations"
        },
        {
          title: "Payment Methods",
          content: "Payment gateway, method used, and transaction references"
        },
        {
          title: "Timeline",
          content: "Payment date, processing time, and status change history"
        }
      ]
    },
    {
      title: "Best Practices",
      content: "Effective payment management:",
      subsections: [
        {
          title: "Regular Monitoring",
          content: "Review payment statuses regularly and address failed payments promptly"
        },
        {
          title: "Dispute Resolution",
          content: "Handle payment disputes quickly and maintain clear communication"
        },
        {
          title: "Financial Reconciliation",
          content: "Regularly reconcile payments with bank statements and gateway reports"
        }
      ]
    }
  ];

  const [searchInput, setSearchInput] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const limit = 10;
  // Typing goes through a timer: searchTerm feeds the query, so without this
  // every keystroke of an order id was a findMany plus a count over every order.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchTerm(searchInput.trim());
      // The page reset happens in the same timer as the term: in a later effect
      // it let one request go out carrying the new search and the old page
      // number before the page-1 request landed.
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);
  const { data, isLoading, isPending, isError, fetchStatus, refetch } = useQuery<
    OrdersApiResponse,
    Error,
    OrdersApiResponse
  >({
    // The status and the search are the server's, like the Orders page: filtering
    // the ten rows of one page in the browser answered "no payments found" for
    // anything on page two, and the count above the table was the count of the
    // page rather than of the filter. A new filter is a new result set, so it
    // starts from page one.
    queryKey: ["admin-orders", page, limit, statusFilter, searchTerm],
    queryFn: async () => {
      const params = new URLSearchParams({
        page: String(page),
        limit: String(limit),
      });
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (searchTerm) params.set("q", searchTerm);
      const res = await axiosInstance.get(
        `/order/api/get-admin-orders?${params.toString()}`
      );
      return res.data;
    },
    // The previous page stays on screen while the next one loads: without it a
    // page change collapsed the table to one "Loading orders..." row, dropped
    // the pager and printed "0 orders" for the length of the request. The rows
    // shown are the previous page's for a few hundred ms and isLoading is false,
    // which is the trade for not lying about the count.
    placeholderData: keepPreviousData,
    staleTime: 1000 * 60 * 5,
  });
  const safeData: OrdersApiResponse =
    data && "orders" in data && "currentPage" in data && "totalPages" in data
      ? data
      : { orders: [], currentPage: 1, totalPages: 1 };
  const orders = safeData.orders;
  // What the read has answered, asked once. `!isError` is true for a paused read as well, so the
  // empty arm below printed "No payments found" and the header printed "0 payments" for a
  // request nothing had answered - a statement about the shop's money made from silence.
  const readState = readStateOf(
    { isPending, isLoading, isError, fetchStatus, data },
    (payload) => Array.isArray((payload as any)?.orders) && (payload as any).orders.length === 0,
  );
  // The other half of the predicate, which this page did not ask. `readStateOf` answers "settled"
  // whenever data is present, whatever the fetch is doing, so a figure on screen with a paused
  // refetch behind it was printed as current with nothing saying when it was read. The seller's
  // payments page asks both questions and says "as of the last read"; this is the same answer here.
  const readIsStale = readStateIsStale({ data, fetchStatus });
  // A page can sit past the end when the data behind it shrinks - the sweep
  // soft-deletes rows, or a filter in another tab moved them - and the pager
  // then says "Page 3 of 2" until something is touched. Step back to the last
  // page that exists, but only on loaded data: while a new query key is fetching
  // there is no data, and clamping against the empty fallback would cancel the
  // page change itself. See pageToClamp.
  useEffect(() => {
    clampPage(page, data?.totalPages, setPage);
  }, [page, data?.totalPages]);
  return (
    <div className="p-6 space-y-6">

      <div className="bg-white border-b border-gray-200 mb-6 shadow-sm rounded-md">
        <div className="px-6 py-4">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Payments</h1>
          <p className="text-gray-600 mt-1">Manage all payments</p>
        </div>
        <div className="flex items-center gap-4">
          <div className="text-sm text-gray-500">
            {readState === "failed" || readState === "paused"
              ? readState === "paused"
                ? "payments not read yet"
                : "payments could not be read"
              : `${safeData.total ?? orders.length} ${
                  (safeData.total ?? orders.length) === 1 ? "payment" : "payments"
                }${readIsStale ? " as of the last read" : ""}`}
          </div>
          <button
            type="button"
            onClick={() => void refreshPayments()}
            className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
          >
            <RefreshCw size={16} /> Refresh
          </button>
          <HelpButton
            onClick={() => setShowHelpModal(true)}
            text="Payments Help"
          />
        </div>
      </div>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1">
          <Input
            placeholder="Search payments by order ID, shop, or buyer..."
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-10"
          />
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="status-filter" className="text-sm">
            Status:
          </label>
          <select
            id="status-filter"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="all">All</option>
            {/* Every word an order can hold, from the list the API accepts, and
                abandoned is offered here on purpose: the sweep soft-deletes
                those orders, so an operator needs this screen to see them
                before it runs. The seller dropdown leaves it out - a seller has
                nothing to do with an abandoned checkout. */}
            {ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </div>
      </div>
      {/* The rate this page's fee column is computed from, where an admin can
          change it. Above the table, because the fee beside every row comes
          from it. */}
      <CommissionRateCard />
      <WithdrawalMinimumCard />
      {/* How long a new payout destination waits before it can be paid. Beside the minimum
          because both are the platform's own money settings, and because a seller's first payout
          is what this one decides the timing of. */}
      <PayoutDestinationHoldCard />
      {/* Above the table, not in it: a rejected read used to print "No payments found" from
          inside the table, which is a statement about the shop's money made from a request
          that never answered - and inside the table's horizontal scroll the sentence is
          clipped on a phone. */}
      {isError ? (
        <div
          className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          role="alert"
        >
          Could not load payments.{" "}
          <button type="button" className="underline" onClick={() => refetch()}>
            Try again
          </button>
        </div>
      ) : null}
      <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-center">Order ID</TableHead>
              <TableHead className="text-center">Shop</TableHead>
              <TableHead className="text-center">Buyer</TableHead>
              <TableHead className="text-center">Seller Earning (after refunds)</TableHead>
              <TableHead className="text-center">Admin Fee (after refunds)</TableHead>
              <TableHead className="text-center">Status</TableHead>
              <TableHead className="text-center">Date</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {readState === "reading" ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-8">
                  <div className="flex items-center justify-center space-x-2">
                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
                    <span>Loading payments...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : readState === "paused" ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-8 text-gray-500">
                  This list has not been read yet. Nothing has gone wrong with it: the request is
                  waiting for a connection, and the rows will appear on their own when one returns.
                </TableCell>
              </TableRow>
            ) : !isError && orders.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={7}
                  className="text-center py-8 text-gray-500"
                >
                  No payments found
                </TableCell>
              </TableRow>
            ) : (
              orders.map((order: any) => {
                // Both money columns are the server's answer: net of what was
                // refunded, and null when the order took no money - a checkout
                // that was never paid, a cancelled or abandoned order. This page
                // used to recompute them from `total` for every row the list
                // returned, so a fee and a seller share were printed for money
                // that never arrived and for money that had gone back (row 408).
                //
                // Cash on delivery still reads "None (cash)" rather than 0.00:
                // the seller collected the whole amount at the door, so a fee
                // there would invent money that was never taken.
                const adminFee = order.platformFee;
                const sellerShare = order.sellerEarning;
                const tookMoney = order.tookMoney === true;
                // The server could not price this row. It sends no figure rather than a zero, and the
                // cells say so rather than printing "Not paid", which would be a claim about money
                // nobody managed to read.
                const unpriced = order.unpriced === true;
                // Money was taken but no fee was ever recorded for this order: the
                // column defaults to 0, so the server cannot tell a recorded zero
                // from a missing one and answers null. The screen says so instead
                // of printing 0.00, which would claim the platform took nothing.
                const feeUnknown = tookMoney && order.feeRecorded === false;
                // A refund that is committed and not settled. The figures stay at
                // full value - the reservation rule every dashboard uses - and the
                // row says the money is on its way back, because this is the screen
                // someone reconciles against Stripe.
                const refundReserved = tookMoney && order.refundReserved === true;
                const isCash = isCashOnDelivery(order.paymentMethod);
                return (
                  <TableRow key={order.id}>
                    <TableCell className="text-center">
                      <span className="text-gray-900 text-sm">
                        {orderReferenceOf(order)}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span className="text-gray-900 text-sm truncate">
                        {order.shop?.name ?? "Unknown Shop"}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span className="text-gray-900">
                        {order.user?.name || "Guest"}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      {unpriced ? (
                        <span className="text-gray-500 text-sm">Could not be priced</span>
                      ) : !tookMoney ? (
                        <span className="text-gray-400 text-sm">Not paid</span>
                      ) : feeUnknown ? (
                        <span className="text-gray-500 text-sm">Not recorded</span>
                      ) : (
                        <>
                          <span className="text-green-600 font-semibold">
                            {formatEgp(sellerShare)}
                          </span>
                          {refundReserved && (
                            <span className="block text-xs text-amber-700 font-semibold">
                              refund pending
                            </span>
                          )}
                        </>
                      )}
                    </TableCell>
                    <TableCell className="text-center">
                      {unpriced ? (
                        <span className="text-gray-500 text-sm">Could not be priced</span>
                      ) : !tookMoney ? (
                        <span className="text-gray-400 text-sm">Not paid</span>
                      ) : feeUnknown ? (
                        <span className="text-gray-500 text-sm">Not recorded</span>
                      ) : isCash ? (
                        <span className="text-purple-600 font-semibold">None (cash)</span>
                      ) : (
                        <>
                          <span className="text-purple-600 font-semibold">
                            {formatEgp(adminFee)}
                          </span>
                          {refundReserved && (
                            <span className="block text-xs text-amber-700 font-semibold">
                              refund pending
                            </span>
                          )}
                        </>
                      )}
                    </TableCell>
                    <TableCell className="text-center">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${orderStatusClass(
                          order.status
                        )}`}
                      >
                        {order.status}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span className="text-gray-700 text-sm">
                        {formatDay(order.createdAt)}
                      </span>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
      {/* Pagination follows the API's own totals: the rows on screen are one
          page, so comparing their count against the limit never showed the
          control and page 1 was the only reachable page. */}
      {(safeData.totalPages > 1) && (
        <div className="flex justify-center items-center gap-2 mt-4">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page === 1}
            className="px-3 py-1 border rounded disabled:opacity-50"
          >
            Previous
          </Button>
          <span>
            Page {safeData.currentPage} of {safeData.totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPage((p) => Math.min(safeData.totalPages, p + 1))}
            disabled={page >= safeData.totalPages}
            className="px-3 py-1 border rounded disabled:opacity-50"
          >
            Next
          </Button>
        </div>
      )}
      
      {/* Payments Management Help Modal */}
      <HelpModal
        isOpen={showHelpModal}
        onClose={() => setShowHelpModal(false)}
        title="Payments Management Guide"
        description="Learn how to effectively monitor and manage all financial transactions, track revenue, and handle payment-related operations on your platform."
        sections={helpSections}
      />
    </div>
  );
};

export default PaymentsPage;
