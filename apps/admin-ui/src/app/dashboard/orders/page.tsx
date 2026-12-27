"use client";
import React, { useEffect, useRef, useState } from "react";
import { ORDER_STATUSES } from "@packages/utils/order-status";
import { clampPage } from "@packages/utils/list-page";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { orderReferenceOf } from "@packages/utils/order-number";
import { Button, Input, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";


import HelpModal, { HelpSection } from "../../shared/components/HelpModal";
import HelpButton from "../../shared/components/HelpButton";
import toast from "react-hot-toast";
import { formatEgp, orderStatusClass } from "@/utils/format-currency";
import { hasReleaseRefusal } from "@packages/utils/release-refusal";
import ReleaseRefusalNote from "./ReleaseRefusalNote";
import { formatDay } from "@packages/utils/date";
import { readStateHasAnswer, readStateOf } from "@packages/utils/query-read-state";

type OrdersApiResponse = {
  orders: any[];
  currentPage: number;
  totalPages: number;
  total?: number;
};

// The word the payment column prints.
//
// It comes from the server, which chooses it with the refund reader every other surface prints
// from (`refundWordInsteadOfPaid`): the row's status stays "Paid" after money goes back, so a
// fully refunded order read as a paid one in the only column an operator scans for payment. The
// page does not re-derive the word - a second reading of the same facts is how the list and the
// order's own page come to disagree - it prints what it was sent, and falls back to the status
// only for a row that carries no word.
const paymentWordOf = (order: any): string => order.paymentWord ?? order.status;

// The second line under the pill, when the server sends one.
//
// The word above it is a claim about where the money is, and on a refund the provider refused it is
// the refund reader's answer for the `manual` status a refusal writes - "Refund blocked", which
// says something stopped it and nobody has handled it yet. That left the row with one pill and nothing else,
// so a refused refund read exactly like no attempt at all on the screen of the person who has to
// act on it. The line is the server's, from the operator's own copy module: the page does not
// re-derive it, for the reason it does not re-derive the word. Null is the ordinary row, and an
// ordinary row renders nothing.
const paymentCaveatOf = (order: any): string | null => order.paymentCaveat ?? null;

// The colour follows the word, not the column: "Paid" is green and a refund is amber in this
// dashboard (the refunds queue's own banner), and painting "Refund issued" the Paid green would
// undo the point of replacing the word.
const paymentWordClassOf = (order: any): string =>
  paymentWordOf(order) === order.status
    ? orderStatusClass(order.status)
    : "bg-amber-100 text-amber-900";

const OrdersPage = () => {
  const [showHelpModal, setShowHelpModal] = useState(false);


  const helpSections: HelpSection[] = [
    {
      title: "Overview",
      content: "The Orders Management page provides comprehensive oversight of all customer orders across your platform. Monitor order status, track payments, and manage the complete order lifecycle from placement to fulfillment.",
      subsections: [
        {
          title: "Order Tracking",
          content: "Monitor all orders in real-time with status updates and payment information"
        },
        {
          title: "Order Management",
          content: "View order details, update status, and manage customer communications"
        },
        {
          title: "Financial Overview",
          content: "Track order values, payment status, and revenue analytics"
        }
      ]
    },
    {
      title: "Order Status Types",
      content: "Understanding different order states:",
      subsections: [
        {
          title: "Pending",
          content: "Orders awaiting payment confirmation or processing"
        },
        {
          title: "Paid",
          content: "Orders with confirmed payment, ready for fulfillment"
        },
        {
          title: "Cancelled",
          content: "Orders that have been cancelled by customer or system"
        }
      ]
    },
    {
      title: "Search & Filtering",
      content: "Efficiently find and organize orders:",
      subsections: [
        {
          title: "Search Function",
          content: "Search by Order ID, shop name, or buyer information"
        },
        {
          title: "Status Filtering",
          content: "Filter orders by status (All, Paid, Pending, Cancelled) to focus on specific order types"
        },
        {
          title: "Date Sorting",
          content: "Orders are displayed with creation dates for chronological tracking"
        }
      ]
    },
    {
      title: "Order Information",
      content: "Key order details displayed:",
      subsections: [
        {
          title: "Order Details",
          content: "Order ID, associated shop, buyer information, and total amount"
        },
        {
          title: "Status Tracking",
          content: "Both payment status and order fulfillment status"
        },
        {
          title: "Timeline",
          content: "Order creation date and status update history"
        }
      ]
    },
    {
      title: "Best Practices",
      content: "Effective order management:",
      subsections: [
        {
          title: "Response Time",
          content: "Monitor pending orders regularly and ensure timely processing"
        },
        {
          title: "Customer Communication",
          content: "Keep customers informed of order status changes and delays"
        },
        {
          title: "Quality Control",
          content: "Review orders for accuracy before marking as fulfilled"
        }
      ]
    }
  ];

  // What the admin is typing, and what the server has been asked for. The input
  // is debounced so a fast typist does not send a request per keystroke.
  const [searchInput, setSearchInput] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const limit = 10;

  // The term the server was last asked for, so the timer below can tell a search
  // that changed from one that did not.
  const askedTerm = useRef(searchTerm);
  useEffect(() => {
    const term = searchInput.trim();
    const timer = setTimeout(() => {
      setSearchTerm(term);
      // The page reset happens in the same timer as the term: in a later effect
      // it let one request go out carrying the new search and the old page
      // number before the page-1 request landed.
      //
      // Only a changed search is a new result set. This timer also runs on mount
      // with the term unchanged, and resetting the page there snapped any page
      // change made inside those 300ms back to page 1: the next page's answer was
      // already in the cache, nothing was observing it, and the screen showed the
      // old page (row 1421).
      if (term !== askedTerm.current) setPage(1);
      askedTerm.current = term;
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);
  // `fetchStatus` beside the other three, because `!isError` is true for a paused read as well: the
  // empty arm under it printed "No orders found" about a list nobody had read.
  const { data, isLoading, isError, fetchStatus, refetch } = useQuery<
    OrdersApiResponse,
    Error,
    OrdersApiResponse
  >({
    queryKey: ["admin-orders", page, limit, searchTerm, statusFilter],
    queryFn: async () => {
      const params = new URLSearchParams({ page: String(page), limit: String(limit) });
      if (searchTerm) params.set("q", searchTerm);
      if (statusFilter !== "all") params.set("status", statusFilter);
      const res = await axiosInstance.get(`/order/api/get-admin-orders?${params.toString()}`);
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
  // The confirmation is sent by a sweep in the order service, so this queues it
  // and the sweep sends it within two minutes. The server refuses an order whose
  // buyer already has the mail, which is why the button is not hidden: the
  // refusal is the honest answer, and a hidden button would leave the admin
  // guessing.
  const [resendingId, setResendingId] = useState<string | null>(null);
  // Only offered where it can do something. The server refuses these orders too,
  // which stays as the backstop for a row that changed between the read and the
  // click; a button that can only be refused is a dead click.
  const canResendConfirmation = (order: any) =>
    Boolean(order?.id) &&
    !order?.notifiedAt &&
    !["Cancelled", "abandoned", "pending_payment"].includes(String(order?.status));
  const resendConfirmation = async (orderId: string) => {
    try {
      setResendingId(orderId);
      const res = await axiosInstance.post(`/order/api/admin-resend-confirmation/${orderId}`);
      toast.success(
        res?.data?.message ||
          "Queued. The next sweep, which runs every 2 minutes, will try to send it. This does not confirm it was delivered.",
      );
    } catch (error: any) {
      toast.error(error?.response?.data?.message || "Could not queue the confirmation.");
    } finally {
      setResendingId(null);
    }
  };

  const safeData: OrdersApiResponse =
    data && "orders" in data && "currentPage" in data && "totalPages" in data
      ? data
      : { orders: [], currentPage: 1, totalPages: 1 };
  const orders = safeData.orders;
  // The search and the status filter are the server's now: filtering here only
  // ever saw the ten rows of the current page.
  const filteredOrders = orders;
  // Data present is an answer whatever the fetch is doing; only a read with nothing behind it can
  // be `paused`, and the empty arm is gated on the read having answered at all. There is no failed
  // arm in the table: the banner above it already says the read failed and offers the retry, and a
  // second sentence inside the table would be one failure stated twice on one screen.
  const ordersState = readStateOf({ data, isLoading, isError, fetchStatus }, (d: any) => !(d?.orders?.length));
  // A page can sit past the end when the data behind it shrinks - the sweep
  // soft-deletes rows, or a filter in another tab moved them - and the pager
  // then says "Page 3 of 2" until something is touched. Clamp on loaded data
  // only: while a new query key is fetching there is no data, and clamping
  // against the empty fallback would cancel the page change itself. Same effect
  // and same helper as the payments screen; see pageToClamp.
  useEffect(() => {
    clampPage(page, data?.totalPages, setPage);
  }, [page, data?.totalPages]);
  return (
    <div className="p-6 space-y-6">
      <div className="bg-white border-b border-gray-200 mb-6 shadow-sm rounded-md">
       <div className="px-6 py-4">
       <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            Orders Management
          </h1>
          <p className="text-gray-600 mt-1">Manage all orders</p>
        </div>
        <div className="flex items-center gap-4">
          <div className="text-sm text-gray-500">
            {safeData.total ?? filteredOrders.length}{" "}
            {(safeData.total ?? filteredOrders.length) === 1 ? "order" : "orders"}
          </div>
          <HelpButton
            onClick={() => setShowHelpModal(true)}
            text="Orders Help"
          />
        </div>
      </div>
       </div>
      </div>
      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1">
          <Input
            placeholder="Search by full order ID, shop, or buyer..."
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
              // A new status is a new result set: back to its first page.
              setPage(1);
            }}
            className="px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="all">All</option>
            {/* Every word an order can hold, from the list the API accepts. The
                list shows pending_payment and abandoned rows, so the filter has
                to be able to select them and to hide them - abandoned is offered
                here on purpose, because the sweep soft-deletes those orders and
                an operator needs to see them before it runs. The seller dropdown
                leaves abandoned out; a seller has nothing to do with one. */}
            {ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </div>
      </div>
      {/* Above the table for the same reason as the payments list: a failed read printed
          "No orders found", which reads as a fact about the day's orders rather than about
          the request, and inside the table it is clipped at narrow widths. */}
      {isError ? (
        <div
          className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          role="alert"
        >
          Could not load orders.{" "}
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
              <TableHead className="text-center">Total</TableHead>
              <TableHead className="text-center">Status</TableHead>
              <TableHead className="text-center">Order Status</TableHead>
              <TableHead className="text-center">Date</TableHead>
              <TableHead className="text-center">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ordersState === "reading" ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center py-8">
                  <div className="flex items-center justify-center space-x-2">
                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
                    <span>Loading orders...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : ordersState === "paused" ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center py-8 text-gray-500">
                  These orders have not been read yet. They are read again when the connection comes
                  back.
                </TableCell>
              </TableRow>
            ) : readStateHasAnswer(ordersState) && filteredOrders.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={8}
                  className="text-center py-8 text-gray-500"
                >
                  No orders found
                </TableCell>
              </TableRow>
            ) : (
              filteredOrders.map((order: any) => (
                <React.Fragment key={order.id}>
                  <TableRow>
                    <TableCell className="text-center">
                      <span className="text-gray-900 text-sm truncate">
                        {orderReferenceOf(order)}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span className="text-gray-900 text-sm truncate">
                        {order.shop?.name ?? "Unknown Shop"}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      {/* Row 2871: an absence, not a kind of buyer. `orders.userId` is a required
                          column, so there is no guest checkout for this word to mean: a missing
                          `user` here is a buyer row that did not resolve - a deleted account, or a
                          relation the read did not load - and "Guest" told an operator a category
                          instead of a gap. The seller's order list says "N/A" for the same row with
                          the same reasoning (row 1819); this screen now says what the rest of the
                          tree says for a value it does not have. */}
                      <span className="text-gray-900">
                        {order.user?.name ?? "N/A"}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span>{formatEgp(order.total)}</span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${paymentWordClassOf(
                          order
                        )}`}
                      >
                        {paymentWordOf(order)}
                      </span>
                      {paymentCaveatOf(order) ? (
                        <div className='mt-1 text-[11px] leading-snug text-amber-800'>
                          {paymentCaveatOf(order)}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-center">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                          order.deliveryStatus === "Delivered"
                            ? "bg-green-100 text-green-800"
                            : order.deliveryStatus === "Out for Delivery"
                            ? "bg-blue-100 text-blue-800"
                            : order.deliveryStatus === "Shipped"
                            ? "bg-purple-100 text-purple-800"
                            : order.deliveryStatus === "Packed"
                            ? "bg-yellow-100 text-yellow-800"
                            : "bg-gray-100 text-gray-800"
                        }`}
                      >
                        {order.deliveryStatus}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <span className="text-gray-700 text-sm">
                        {formatDay(order.createdAt)}
                      </span>
                    </TableCell>
                    <TableCell className="text-center">
                      <div className="flex flex-col items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-blue-600 hover:text-blue-800 border-blue-200 hover:bg-blue-50"
                          onClick={() =>
                            (window.location.href = `/order/${order.id}`)
                          }
                        >
                          Update Status
                        </Button>
                        {canResendConfirmation(order) && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="text-gray-700 border-gray-200 hover:bg-gray-50"
                            disabled={resendingId === order.id}
                            onClick={() => resendConfirmation(order.id)}
                          >
                            {resendingId === order.id ? "Queueing..." : "Resend confirmation"}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  {/* A held order says why, on the line under it. The note is its
                      own component: it measures the visible width of the table so a
                      sentence cannot be clipped by the sideways scroll at 1024 and
                      1280. Read only: nothing on this screen writes a refusal, a case
                      or a release. */}
                  {hasReleaseRefusal(order) ? (
                    <TableRow className="bg-amber-50 hover:bg-amber-50">
                      <TableCell colSpan={8} className="p-0">
                        <ReleaseRefusalNote order={order} />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </React.Fragment>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {/* Pagination follows the API's own totals: the rows on screen are one
          page, so comparing their count against the limit never showed the
          control and page 1 was the only reachable page. */}
      {safeData.totalPages > 1 && (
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
      {/* Modals for delete/restore can be added here if needed */}
      
      {/* Orders Management Help Modal */}
      <HelpModal
        isOpen={showHelpModal}
        onClose={() => setShowHelpModal(false)}
        title="Orders Management Guide"
        description="Learn how to effectively manage and track customer orders throughout the complete order lifecycle on your platform."
        sections={helpSections}
      />
    </div>
  );
};

export default OrdersPage;
