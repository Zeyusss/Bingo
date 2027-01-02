'use client';
import { useMemo } from 'react';
import {
  useReactTable,
  getCoreRowModel,
  flexRender,
} from '@tanstack/react-table';
import { useQuery } from '@tanstack/react-query';
import { readStateIsStale, readStateOf } from "@packages/utils/query-read-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";

import axiosInstance from 'apps/seller-ui/src/utils/axiosInstance';
import Pagination from 'apps/seller-ui/src/shared/components/pagination/Pagination'
import FilterControls from 'apps/seller-ui/src/shared/components/filters/FilterControls'
import { usePaginationAndFilters } from 'apps/seller-ui/src/hooks/usePaginationAndFilters'
import { formatEgp } from "@packages/utils/currency";
import { formatDay } from "@packages/utils/date";
import { isCashOnDelivery } from "@packages/utils/payment-method";
import { shortOrderId } from "apps/seller-ui/src/shared/utils/short-order-id";
import { refundedReading, refundOwedReading } from "@packages/utils/order-status";
import { DEFAULT_RELEASE_WAIT_DAYS } from "@packages/utils/seller-ledger";
import { SELLER_WALLET_QUERY_KEY, fetchSellerWallet } from "apps/seller-ui/src/shared/utils/seller-wallet";
import {
  chargebackRevenueEffectLine,
  chargebackWalletTakenLine,
} from "@packages/utils/chargeback-close-copy";

const PAYMENT_SORT_OPTIONS = [
  { value: "createdAt", label: "Date Created" },
  { value: "total", label: "Total" },
  // Same reason as the orders list: the handler orders by the stored status
  // string, so the groups sort by that value rather than by lifecycle order, and
  // the rows of one status still land together.
  { value: "status", label: "Status" },
  { value: "deliveryStatus", label: "Delivery Status" },
];


const fetchPayments = async (queryString: string) => {
  // The totals come from the server, over every order the filter matches. This
  // page used to add up the ten rows it had been handed and call that Total
  // Revenue, and to recompute the platform fee from a 0.1 literal the server
  // never sent - so the seller read a number that was neither their revenue nor
  // the fee they were charged.
  const res = await axiosInstance.get(`/order/api/get-seller-payments?${queryString}`);
  const payments = res.data.payments || [];
  const pagination = res.data.pagination || { total: 0, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false };

  return {
    payments,
    pagination,
    // Absent, not zeroed. This used to default the whole summary to zeros, and the page above reads
    // `data?.summary` - so the default here made every figure on the page a real zero and the
    // page's own guard never ran: a read that answered without a summary, or an older order-service
    // that does not send one, rendered as a shop that had earned nothing, been charged nothing and
    // was owed nothing. Every field on the page is read through `summary?.x`, and a figure that is
    // not there prints the state of the request instead, so nothing downstream needs the object.
    summary: res.data.summary,
  };
};

const SellerPayments = () => {
  const {
    limit,
    search,
    sortBy,
    sortOrder,
    filters,
    setPage,
    setLimit,
    setSearch,
    setSortBy,
    setSortOrder,
    setFilter,
    clearFilters,
    queryString,
  } = usePaginationAndFilters({
    defaultLimit: 10,
    defaultSortBy: 'createdAt',
    defaultSortOrder: 'desc',
    additionalFilters: {
      dateFrom: '',
      dateTo: '',
    },
  })

  const { data, isLoading, isPending, isError, fetchStatus } = useQuery({
    queryKey: ['seller-payments', queryString],
    queryFn: () => fetchPayments(queryString),
    staleTime: 1000 * 60 * 5,
  });
  // What the read has actually told this page, asked once instead of inferred from `isLoading`.
  // `!isLoading` is true for a paused read as well as for a failed one, so the words below used to
  // call a paused request "could not be read" and print figures for a shop whose read had not
  // answered - the shape `readStateOf` exists to stop.
  const readState = readStateOf(
    { isPending, isLoading, isError, fetchStatus, data },
    (payload) => Array.isArray((payload as any)?.payments) && (payload as any).payments.length === 0,
  );
  // A settled answer whose refetch is paused is a figure that is true as of a read that has not
  // been refreshed, which is a different claim from a current one and has to say so.
  const readIsStale = readStateIsStale({ data, fetchStatus });

  const payments = data?.payments || []
  const pagination = data?.pagination || { total: 0, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false }
  // The shop's own release delay, from the server, with the platform default only for a response
  // that carries no figure at all. The sentence under the pills names it: a shop given a longer
  // hold reads its own term rather than the default.
  // A number, not something that converts to one: `Number(null)` is 0 and finite, so a response
  // carrying null would take the zero arm below and promise a shop on a longer hold that its money
  // is released straight away. The wallet figure fifteen lines down is guarded the same way.
  const sentDelay = data?.summary?.releaseDelayDays;
  const releaseDelayDays =
    typeof sentDelay === "number" && Number.isFinite(sentDelay) ? sentDelay : DEFAULT_RELEASE_WAIT_DAYS;
  // The wait is counted from the SALE, and the delivery puts a floor under it: an order released on
  // the sale clock alone could pay a seller for a parcel that never arrived. The clause says both,
  // so "released 2 days later" cannot be read as two days after this list row's delivery.
  // The buyer's confirmation is the anchor and the sale's wait is the fallback, so the clause names
  // both before it names the floor - the order it happens in.
  const releaseClause =
    releaseDelayDays === 0
      ? "as soon as the buyer confirms receipt, or with no wait after the sale, and never before the delivery plus its buffer"
      : releaseDelayDays === 1
        ? "as soon as the buyer confirms receipt, or a day after the sale, and never before the delivery plus its buffer"
        : `as soon as the buyer confirms receipt, or ${releaseDelayDays} days after the sale, and never before the delivery plus its buffer`;
  // The floor's own number, when the response carries it: "its buffer" is the fallback for a
  // response that names no figure, which is a statement about the read rather than about the shop.
  const sentBuffer = data?.summary?.releaseBufferDays;
  const releaseFloor =
    typeof sentBuffer === "number" && Number.isFinite(sentBuffer)
      ? releaseClause.replace(
          "the delivery plus its buffer",
          sentBuffer === 0
            ? "the delivery"
            : sentBuffer === 1
              ? "a day after delivery"
              : `${sentBuffer} days after delivery`,
        )
      : releaseClause;
  // Every figure on this page is read, never defaulted. `data?.summary || { ...zeros }` was the
  // defect this cut fixes: an order-service read that failed rendered as a shop that had earned
  // nothing - "Your earnings: 0.00 EGP", "Revenue before fees: 0.00 EGP", "Platform fees: 0.00 EGP",
  // "0 payments" over "No confirmed payments yet" - and a seller in an outage read four statements
  // about their shop where the truth was one statement about the request. A real zero and a failed
  // read are different facts and must not print the same (row 1846's rule, on the rest of this page).
  const summary = data?.summary;
  const paymentsRead = Array.isArray(data?.payments);
  // The state word for a figure this page does not have, in the voice the wallet badge already uses
  // fifteen lines up, and with three words rather than two: "reading" while a fetch is in flight,
  // "not read yet" for a read that has not answered and is not coming until the connection returns,
  // "could not be read" only once the read has actually failed. Two words forced the paused read
  // into one of the other two, and both of those state a fact about the shop.
  const figureState =
    readState === "failed" ? "could not be read" : readState === "paused" ? "not read yet" : "reading";
  const figureText = (value: unknown): string =>
    typeof value === "number" && Number.isFinite(value)
      ? readIsStale
        ? `${formatEgp(value)} as of the last read`
        : formatEgp(value)
      : figureState;
  // The count is a figure too, and "0 payments" over an empty list is the same false statement in
  // the header as it is in the body.
  const countText = paymentsRead
    ? readIsStale
      ? `${pagination.total} payments as of the last read`
      : `${pagination.total} payments`
    : readState === "failed"
      ? "payments could not be read"
      : readState === "paused"
        ? "payments not read yet"
        : "reading payments";

  // The wallet, for the one figure on this page that is money in hand. Same key and same fetch
  // as the withdrawals page, so the two screens read one balance: this page's own totals are
  // sums over the payments the filter matched, and the wallet credits an order only when it is
  // delivered, then releases it after the shop's delay. A seller read the earnings figure as
  // their balance and found the withdrawal form offering something smaller.
  const wallet = useQuery({
    queryKey: SELLER_WALLET_QUERY_KEY,
    // Invoked rather than passed by reference: `fetchSellerWallet` takes an options object now, and
    // React Query calls a queryFn with a context - so passing the function itself is both a type
    // error and, in behaviour, a read that would see `context.quiet` as undefined. This page's
    // failure has its own surface, so it stays unquiet, which is the behaviour it had before.
    queryFn: () => fetchSellerWallet(),
  });
  // A number, not something that converts to one: `Number(null)` is 0 and finite, so a payload
  // that came back without a figure would take the figure arm and print "0.00 EGP" - a balance
  // this page does not have. The route sends a number today, and this is about the sentence being
  // true rather than about today's producer.
  const walletAvailable = wallet.data?.availableMinor;
  const availableMinor =
    typeof walletAvailable === "number" && Number.isFinite(walletAvailable) ? walletAvailable : undefined;
  // A read that failed, or one that came back without a figure, says so. Printing 0.00 for it
  // would state a fact about the seller's balance that this page does not have.
  const walletState = readStateOf({
    isPending: wallet.isPending,
    isLoading: wallet.isLoading,
    isError: wallet.isError,
    fetchStatus: wallet.fetchStatus,
    data: wallet.data,
  });
  const walletIsStale = readStateIsStale({ data: wallet.data, fetchStatus: wallet.fetchStatus });
  // What a case is holding, from the same wallet payload and therefore from the same subtraction:
  // `heldMinorForShop` is the one place a hold is computed, and a second derivation here is how two
  // screens start disagreeing about the same shop. A number or nothing, never a zero the payload did
  // not send - `Number(null)` is 0 and finite, and "nothing is held" is a claim about a case.
  const walletHeld = wallet.data?.heldMinor;
  const heldMinor =
    typeof walletHeld === "number" && Number.isFinite(walletHeld) ? walletHeld : undefined;
  // What chargebacks have actually taken out of this wallet, from the ledger's own total - the figure
  // the "Chargeback losses" pill on this page is NOT. That one is a revenue effect summed over the
  // orders the filter matched; this one is money that left the wallet, and until this line existed the
  // seller had no way to tell the two apart on one screen. A number or nothing, never a zero the
  // payload did not send.
  const walletChargedBack = wallet.data?.chargedBackMinor;
  const chargedBackMinor =
    typeof walletChargedBack === "number" && Number.isFinite(walletChargedBack)
      ? walletChargedBack
      : undefined;
  // The earnings badge above is a true sum, and it counts money a case has frozen: that money was
  // earned, it is just not the seller's to withdraw while the case is open. The row this fixes is a
  // seller reading "Your earnings" with a held order inside it and no word anywhere on the page
  // saying so. The figure is not moved out of earnings - it was earned - so the hold is named beside
  // it, with the one thing the seller needs to know about it.
  //
  // Printed when there is something to print, and also when the figure could not be read: silence
  // on a failed wallet read would read as "nothing is held", which is the same false statement the
  // available badge refuses to make. Zero is the only state that prints nothing, and it prints
  // nothing because it is the only state where there is nothing to say.
  // The wallet's own three words, in one place. The balance badge, the hold line and the chargeback
  // line all describe the same read, so a failed wallet read cannot read as "reading" on one pill and
  // "could not be read" on the badge beside it - which is what the chargeback pill did when it took its
  // word from the payments summary's read state instead of the wallet's.
  const walletFigureWord =
    walletState === "reading"
      ? "reading your wallet"
      : walletState === "paused"
        ? "not read yet"
        : "could not be read just now";

  const heldText =
    heldMinor !== undefined
      ? heldMinor > 0
        ? `Held by a case: ${formatEgp(heldMinor / 100)}${walletIsStale ? " as of the last read" : ""} - counted in your earnings above, released when the case closes`
        : null
      : `Held by a case: ${walletFigureWord}`;

  const availableText =
    availableMinor !== undefined
      ? `Available to withdraw: ${formatEgp(availableMinor / 100)}${walletIsStale ? " as of the last read" : ""}`
      : // The last word covers a settled payload with no figure in it as well as a failed read: a
        // payload this page cannot read the balance from is the same sentence for this one figure,
        // and not the same as zero, which is what the page printed before row 1846's rule reached it.
        `Available to withdraw: ${walletFigureWord}`;

  const columns = useMemo(
    () => [
      {
        accessorKey: 'id',
        header: 'Order ID',
        cell: ({ row }: any) => (
          <span className="text-gray-800 text-sm font-medium">
            {shortOrderId(row.original)}
          </span>
        ),
      },
      {
        accessorKey: 'user.name',
        header: 'Buyer',
        cell: ({ row }: any) => (
          <span className="text-gray-800 font-medium">
            {/* An absence, not a kind of buyer: `orders.userId` is required, so
                there is no guest checkout for this word to mean, and a missing
                `user` here is a buyer row that did not resolve. The rest of the
                tree says "N/A" for a value it does not have. */}
            {row.original.user?.name ?? 'N/A'}
          </span>
        ),
      },
      {
        header: 'Seller Earning',
        // What the server says this order paid the shop. The page does not
        // subtract anything itself: the fee is the platform's to know.
        cell: ({ row }: any) =>
          // null is "this order's fee was never recorded", so the shop's share
          // is not known either. A dash is the honest answer; 0.00 would read as
          // an order that earned nothing.
          row.original.sellerEarning == null ? (
            <span className="text-gray-500 font-semibold">Not recorded</span>
          ) : (
            <span className="text-orange-600 font-semibold">
              {formatEgp(row.original.sellerEarning)}
            </span>
          ),
      },
      {
        header: 'Platform Fee',
        cell: ({ row }: any) => {
          // Three answers, not two, and the zero is read from the payment method
          // rather than from the fee. A cash order carries no fee: nothing was
          // charged online for it, so the page says so in words. An order whose
          // fee was never recorded reports null and says "Not recorded". A card
          // order reading 0 is a recorded zero now - a waived commission - so it
          // prints 0.00 like any other recorded number instead of being called
          // cash.
          if (row.original.feeRecorded === false) {
            return <span className="text-gray-500 font-semibold">Not recorded</span>;
          }
          if (isCashOnDelivery(row.original.paymentMethod)) {
            return <span className="text-gray-600 font-semibold">None (cash)</span>;
          }
          return (
            <span className="text-gray-600 font-semibold">
              {formatEgp(row.original.platformFee)}
            </span>
          );
        },
      },
      {
        // What went back on this payment (row 913), through the shared reading rather than a
        // rule of this screen's own. Settled money answers whenever it is there; a row whose
        // status says "refunded" with no marker answers with the cap, because the status says
        // the money went back and the earning under it was netted from that same figure - a
        // dash there makes the row contradict itself. Any other row has nothing to print.
        // The buyer's order page keeps its own fallback until row 2435 adopts this reading.
        header: 'Refunded',
        cell: ({ row }: any) => {
          const reading = refundedReading(row.original);
          if (reading.kind === "none") return <span className="text-gray-400">-</span>;
          return (
            <span className="text-amber-700 font-semibold">
              {formatEgp(reading.refundedMinor / 100)}
            </span>
          );
        },
      },
      {
        // What a person still has to send, read through the same call the badge above the
        // table makes, so the row and the badge cannot disagree. `refundOwedMinor` alone is
        // the cap the queue recorded when the row was parked, and nothing lowers it when
        // money moves afterwards, so printing it raw shows a debt the provider has already
        // paid. The reading answers three other ways and each has its own word rather than a
        // dash: a dash reads as "nothing here", and "we could not price this one" is not
        // nothing - the badge on this screen counts it.
        //
        // The heading is short on purpose: "Still owed back" wrapped to three lines at 1280
        // and made the header row taller than the body.
        header: 'Owed back',
        cell: ({ row }: any) => {
          // The server's reading when the row carries one: it is the same reading the summary
          // above was priced from, and it is the only one that can see the fold - the endpoint
          // does not put the snapshot on the wire. The local read stays for a row that arrives
          // without one, which is every row of an older payload.
          const reading = row.original?.owedReading ?? refundOwedReading(row.original);
          if (reading.kind === "priced") {
            return <span className="text-gray-700 font-semibold">{formatEgp(reading.owedMinor / 100)}</span>;
          }
          if (reading.kind === "unpriced") {
            // "Not priced" read as a price for the refund, not as the cap's absence. The
            // column owns the quantity, so it names it: nothing recorded what this row's
            // refund is owed at, and that is a sentence rather than a dash.
            return <span className="text-gray-500 font-semibold">No cap recorded</span>;
          }
          if (reading.kind === "verifying") {
            return <span className="text-gray-500 font-semibold">Waiting on provider</span>;
          }
          return <span className="text-gray-400">-</span>;
        },
      },
      {
        // The word the server sent, not the raw collection status. `status` is "Paid" on a
        // row whose money has gone back and on one whose refund the provider has not
        // confirmed, so printing it put a green "Paid" under a pill counting exactly those
        // rows as money still to send. The fallback is there so a row from an older payload
        // still prints something rather than a blank cell.
        accessorKey: 'paymentWord',
        header: 'Status',
        cell: ({ row }: any) => {
          const word = row.original.paymentWord ?? row.original.status;
          return (
            <span className="inline-flex flex-col items-start gap-1">
              <span
                className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold ${
                  word === 'Paid'
                    ? 'bg-green-100 text-green-700'
                    : word !== row.original.status
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-gray-100 text-gray-700'
                }`}
              >
                {word}
              </span>
              {/* Whether the buyer has confirmed receipt, per row. The release date on this row can
                  move because a buyer has not tapped, and a seller looking at a date with no visible
                  cause reads it as the platform holding their money. It lives on the row rather than
                  on the wallet card because that figure is the whole shop's and this fact is one
                  order's. */}
              <span className="text-[11px] text-gray-500" data-testid="receipt-fact">
                {row.original.deliveryConfirmedAt
                  ? `Buyer confirmed ${formatDay(row.original.deliveryConfirmedAt)}`
                  : 'Buyer has not confirmed receipt'}
              </span>
            </span>
          );
        },
      },
      {
        accessorKey: 'createdAt',
        header: 'Date',
        cell: ({ row }: any) => {
          return (
            <span className="text-gray-700 text-sm">
              {formatDay(row.original.createdAt)}
            </span>
          );
        },
      },
    ],
    []
  );

  const table = useReactTable({
    data: payments,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div className="min-h-screen bg-[#F4F2EF] bg-[url('/wood-texture.jpg')] bg-cover bg-center bg-fixed p-6 space-y-6">
      <div className="mb-8 flex flex-col gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900 font-[Poppins]">Payments Management</h1>
          <p className="text-lg text-gray-600 mt-2 font-[Work Sans]">Track your earnings and payment history</p>
          {/* A seller paid in cash at the door looks here and does not see the
              order at first: a cash sale is counted once the order reaches Paid,
              which the buyer's confirmation or the lifecycle job's 7-day
              confirmation does. That is when it appears, and it is not when the
              money does - a confirmed cash order is Paid and earns nothing until
              the courier's cash is recorded as remitted (recordCashRemittance,
              wallet.ts), so the sentence below names both moments instead of one.
              It stays a summary rather than a list of routes, because a list here
              would read as exhaustive and is not. */}
          <p className="text-sm text-gray-500 mt-1 font-[Work Sans]">
            Card payments appear when they succeed. A cash-on-delivery order appears once it is confirmed received, and its money becomes available once we record that the courier has handed the cash over, which is not when the buyer confirms receipt.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div
            data-testid="count-pill"
            className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm"
          >
            <span className="text-sm font-medium text-gray-700 font-[Work Sans]">{countText}</span>
          </div>
          {/* The only figure here that is money in hand, and the one a seller came to this
              page to find. Read from the wallet endpoint, never from these payments: the
              totals below are sums over the payments the filter matched, and the wallet holds
              what has been delivered and released. It is shop-wide, so the filters below do
              not move it, and the sentence under these badges says so. */}
          {/* This pill carries a sentence, not only a figure: "Available to withdraw: could not be
              read just now" is the state a seller most needs to read, and as `shrink-0
              whitespace-nowrap` in a wrapping row it measured 428px wide at x=24 in a 390px
              viewport - right edge 452, page scrollWidth still 390, so the phone showed
              "Available to withdraw: could not be read jus" and the rest was cut with nothing to
              scroll. The loading pill overran by 5px and lost its right border the same way. It
              may now wrap inside itself and give width back, like the owed sentence above it
              (row 1776); the radius goes to rounded-2xl because a two-line capsule clips its own
              words at rounded-full. */}
          <div className="bg-emerald-50 min-w-0 max-w-full px-4 py-2 rounded-2xl border border-emerald-200 shadow-sm">
            <span className="text-sm text-emerald-800 font-semibold font-[Work Sans]">
              {availableText}
            </span>
          </div>
          {/* The headline is earnings, not revenue.
              It used to lead with "Total Revenue (after refunds)" and print "Your
              earnings" smaller beside it, so the largest figure on the page was money
              the platform had already kept (row 1820). Earnings is net revenue less the
              recorded fee, less the chargeback losses a person recorded - the figure the
              dashboard's own card now leads with, so the two screens name one number as
              the seller's money instead of three. */}
          <div className="bg-orange-50 shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-orange-200 shadow-sm">
            <span className="text-sm text-orange-700 font-semibold font-[Work Sans]">
              Your earnings: {figureText(summary?.earningsAfterLossesTotal)}
            </span>
          </div>
          {/* Beside the earnings badge, because it is a qualifier on that figure and not a figure
              of its own: money a case is holding was earned, so it stays in the total above, and
              what the seller needs is to know that part of it is not theirs to withdraw yet. Only
              when there is something to say - a zero hold prints nothing, and a hold that could not
              be read prints its state rather than a zero. */}
          {heldText && (
            <div
              data-testid="held-pill"
              className="bg-amber-50 min-w-0 max-w-full px-4 py-2 rounded-2xl border border-amber-200 shadow-sm"
            >
              <span className="text-sm text-amber-800 font-[Work Sans]">{heldText}</span>
            </div>
          )}
          {/* Revenue keeps its own badge rather than disappearing: it is the figure the
              per-row totals and the fee are computed against, and a seller comparing a
              row to the headline needs to see the step between them. The label says which
              side of the fee it is on, which is what row 407 was about. */}
          <div className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm">
            <span className="text-sm text-gray-700 font-[Work Sans]">
              Revenue before fees: {figureText(summary?.totalRevenue)}
            </span>
          </div>
          {/* The reason the net figure is lower than the totals on the rows beside
              it. "After refunds" without an amount leaves the seller unable to tell
              one refund from ten, so the amount given back and the amount taken
              before it are printed here, next to the net (row 407). */}
          {((summary?.refundsTotal || 0) > 0) && (
            <div className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm">
              <span className="text-sm text-gray-700 font-[Work Sans]">
                Refunds: {formatEgp(summary?.refundsTotal ?? 0)} (before refunds {formatEgp(summary?.grossRevenue ?? 0)})
              </span>
            </div>
          )}
          {/* Its own line, because it is its own fact: the bank took this money, the
              seller never refunded it, and a decided chargeback loss used to sit inside
              the Refunds figure above - telling a seller they had paid out money they
              never paid out, while the open ones were already listed separately
              (row 1366). Printed only when there is an amount, like the line above. */}
          {((summary?.lossesTotal || 0) > 0) && (
            <div className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm">
              <span className="text-sm text-gray-700 font-[Work Sans]">
                {chargebackRevenueEffectLine(summary?.lossesTotal ?? 0)}
              </span>
            </div>
          )}
          {/* And beside it, the figure the seller actually needs: what chargebacks have taken out of
              the wallet, from the wallet's own total rather than from a sum over the orders this page
              matched. Two different facts wore one name here - this page's pill said "Chargeback
              losses" over a revenue effect while the wallet stated a larger figure it had really
              debited - so the two now print side by side, each named for what it is. Printed when
              there is something to say, and when the wallet could not be read, so silence never
              reads as "nothing was taken". */}
          {(typeof chargedBackMinor === "number" ? chargedBackMinor > 0 : walletState !== "settled") && (
            <div
              data-testid="chargeback-wallet-pill"
              className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm"
            >
              <span className="text-sm text-gray-700 font-[Work Sans]">
                {typeof chargedBackMinor === "number"
                  ? chargebackWalletTakenLine(chargedBackMinor)
                  : `Taken from your wallet by chargebacks: ${walletFigureWord}`}
              </span>
            </div>
          )}
          {/* Beside the net figure, never inside it: a chargeback has taken
              nothing yet, and a refund nobody has sent is not money returned
              (row 840). Each only when there is an amount to name. */}
          {(summary?.atRiskTotal || 0) > 0 && (
            <div className="bg-amber-50 shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-amber-200 shadow-sm">
              <span className="text-sm text-amber-800 font-[Work Sans]">
                At risk: {formatEgp(summary?.atRiskTotal ?? 0)} (open chargeback)
              </span>
            </div>
          )}
          {/* This one is a sentence, not a badge: it names a figure and then one clause per
              reason a row could not be priced, so it grows with the shop. It carried the same
              `shrink-0 whitespace-nowrap` as the pills around it, which made it the one pill that
              could neither give width back nor wrap - at 1280 it ran past the content area and the
              card's `overflow-hidden` cut it mid-phrase, at "the provider has not confirmed". So it
              may wrap inside itself and it may shrink; the radius goes from `rounded-full` to
              `rounded-2xl` because a two-line capsule has ends that clip the words. */}
          {((summary?.owedTotal || 0) > 0 || (summary?.owedUnknownCount || 0) > 0 || (summary?.owedVerifyingCount || 0) > 0) && (
            <div
              data-testid="owed-pill"
              className="bg-amber-50 min-w-0 max-w-full px-4 py-2 rounded-2xl border border-amber-200 shadow-sm"
            >
              <span className="text-sm text-amber-800 font-[Work Sans]">
                {(summary?.owedTotal || 0) > 0
                  ? `Refunds still to send: ${formatEgp(summary?.owedTotal ?? 0)} (back to buyers)`
                  : "Refunds still to send: none we can price"}
                {[
                  (summary?.owedUnknownCount || 0) > 0
                    ? ` - ${summary?.owedUnknownCount} order${summary?.owedUnknownCount === 1 ? "" : "s"} we could not price`
                    : "",
                  (summary?.owedVerifyingCount || 0) > 0
                    ? ` - ${summary?.owedVerifyingCount} order${summary?.owedVerifyingCount === 1 ? "" : "s"} whose refund the provider has not confirmed`
                    : "",
                ].join("")}
              </span>
            </div>
          )}
          <div className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm">
            <span className="text-sm text-gray-700 font-[Work Sans]">
              Platform fees: {figureText(summary?.platformFeeTotal)}
            </span>
          </div>
          {/* The rule for reading that figure on a refunded order (row 4010). A refunded
              order prices its commission on what the buyer kept, and a commission returned
              on its own cannot be told apart from one nobody recorded - the two readings
              point in opposite directions about the seller's money, so the line that prints
              the figure says which one it is. The count is the rows the platform gave the
              commission back on when it paid the refund itself, which is the rail the
              card provider was not asked about.

              Two silences closed beside it, both measured against the arithmetic rather than
              the sentence (row 4,412): the share ROUNDS to the nearest piastre, so it can
              differ from the provider's own reversal by one, and an order a coupon took to
              nothing KEEPS its whole fee - `recordedFeeMinor` answers the recorded fee for
              any row whose total is zero, because the commission is taken before the coupon.
              The sentence's own rule ("counted on what the buyer kept") predicts zero there,
              and a seller who reads it would expect a commission back that is not coming. */}
          <p className="basis-full text-xs text-gray-600 font-[Work Sans]" data-testid="platform-fee-rule">
            Fees on refunded orders are counted on what the buyer kept: a full refund returns the
            commission, a part refund returns its share rounded to the nearest piastre
            {/* The by-hand clause belongs to the refunded-order sentence, whose subject it counts:
                below the coupon sentence, "them" sat one sentence away from its antecedent and read
                as a count of coupon-zeroed orders. */}
            {(summary?.feeReturnedByHandCount || 0) > 0
              ? ` - on ${summary.feeReturnedByHandCount} of them the platform paid the refund by hand, so the commission came back from it rather than from the card provider`
              : ""}
            . An order a coupon took to nothing keeps its whole fee, because the commission is taken
            before the coupon and the discount is the shop's to carry.
          </p>
          {/* The deduction the headline made, and the part of it no row could absorb.
              A total can deduct less than the losses recorded, because a row gives up only
              what it has left - and what it has left can be short for two reasons, a loss
              bigger than the order or a fee that was, so the badge names the effect rather
              than the cause it cannot tell apart from here. */}
          {(summary?.lossesDeductedTotal || 0) > 0 && (
            <div className="bg-white shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-gray-200 shadow-sm">
              <span className="text-sm text-gray-700 font-[Work Sans]">
                Chargebacks deducted: {formatEgp(summary?.lossesDeductedTotal ?? 0)}
              </span>
            </div>
          )}
          {(summary?.lossesExceedingEarningTotal || 0) > 0 && (
            <div className="bg-amber-50 shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-amber-200 shadow-sm">
              <span className="text-sm text-amber-800 font-[Work Sans]">
                {formatEgp(summary?.lossesExceedingEarningTotal)} of recorded losses found nothing left to absorb on its own order and is not deducted here
              </span>
            </div>
          )}
          {/* A total that leaves rows out has to say so, or it reads as the whole
              figure. These are the orders whose fee was never recorded: their
              revenue is counted above, their fee and earning are not, because
              nobody recorded them. */}
          {summary?.unrecordedFeePayments > 0 && (
            <div className="bg-amber-50 shrink-0 whitespace-nowrap px-4 py-2 rounded-full border border-amber-200 shadow-sm">
              <span className="text-sm text-amber-800 font-[Work Sans]">
                {formatEgp(summary?.unrecordedFeeTotal ?? 0)} of order value across {summary?.unrecordedFeePayments} {summary?.unrecordedFeePayments === 1 ? "order" : "orders"} left out: no recorded fee
              </span>
            </div>
          )}
        </div>
        {/* Two figures that were read as one. The wallet's answer and this page's sums cover
            different populations and different moments, so the page says which is which rather
            than leaving a seller to subtract one from the other and call the gap a mistake. */}
        <p className="text-sm text-gray-500 mt-1 font-[Work Sans]">
          Available to withdraw is your wallet&apos;s figure across all your orders, and the filters below do not change it. Your earnings here count every paid order the filter matches: the wallet credits an order on delivery and releases it {releaseFloor}, so a payment can appear in this list before any of it is withdrawable. Your withdrawals page shows what is still to be released, what a case is holding, and what you have already asked for.
        </p>
      </div>

      <FilterControls
        searchValue={search}
        onSearchChange={setSearch}
        sortBy={sortBy}
          sortOptions={PAYMENT_SORT_OPTIONS}
        onSortChange={setSortBy}
        sortOrder={sortOrder}
        onSortOrderChange={setSortOrder}
        filters={{
          dateFrom: {
            value: filters.dateFrom,
            onChange: (value) => setFilter('dateFrom', value),
          },
          dateTo: {
            value: filters.dateTo,
            onChange: (value) => setFilter('dateTo', value),
          },
        }}
        onClearFilters={clearFilters}
        placeholder="Search by order ID or buyer name"
      />

      <div className="bg-white rounded-2xl border border-orange-100 overflow-hidden shadow-lg">
        <Table>
          <TableHeader>
            <TableRow className="bg-orange-50/50">
              {table.getHeaderGroups()[0].headers.map((header) => (
                <TableHead key={header.id} className="text-center font-semibold text-gray-800 font-[Poppins]">
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {readState === "reading" ? (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-orange-500" />
                    <span className="text-gray-600 font-[Work Sans]">Loading payments...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : readState === "paused" ? (
              // A read that has not answered and is not coming until the connection returns. It is
              // neither loading nor failed, and the failure sentence below told a seller their
              // payments could not be read while nothing had been refused.
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center">
                      <span className="text-2xl">📶</span>
                    </div>
                    <div className="text-center">
                      <p className="text-gray-600 font-semibold font-[Work Sans]">
                        Your payments have not been read yet
                      </p>
                      <p className="text-sm text-gray-500 font-[Work Sans]">
                        Nothing has gone wrong with them: this page reads them from the server, and the
                        request is waiting for a connection. It will go on its own when one returns.
                      </p>
                    </div>
                  </div>
                </TableCell>
              </TableRow>
            ) : readState === "failed" ? (
              // A failed read is not an empty list. "No confirmed payments yet" over a request that
              // never answered tells a seller their shop has taken nothing, which is the same false
              // statement as the 0.00 badges above it, one row further down.
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center">
                      <span className="text-2xl">⚠️</span>
                    </div>
                    <div className="text-center">
                      <p className="text-gray-600 font-semibold font-[Work Sans]">
                        Could not read your payments just now
                      </p>
                      <p className="text-sm text-gray-500 font-[Work Sans]">
                        This is not an empty list: the page has no answer about these payments until
                        it can read them again. Reload to try again.
                      </p>
                    </div>
                  </div>
                </TableCell>
              </TableRow>
            ) : readState === "empty" || table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center">
                      <span className="text-2xl">💰</span>
                    </div>
                    <div className="text-center">
                      <p className="text-gray-600 font-semibold font-[Work Sans]">No confirmed payments yet</p>
                      <p className="text-sm text-gray-500 font-[Work Sans]">
                        A cash-on-delivery order appears here once it is confirmed received, and its money becomes available once we record that the courier has handed the cash over, which is not when the buyer confirms receipt. Card payments appear as soon as they succeed.
                      </p>
                    </div>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id} className="hover:bg-orange-50/30 transition-colors">
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id} className="text-center font-[Work Sans]">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <Pagination
        currentPage={pagination.page}
        totalPages={pagination.totalPages}
        totalItems={pagination.total}
        itemsPerPage={limit}
        onPageChange={setPage}
        onItemsPerPageChange={setLimit}
        hasNext={pagination.hasNext}
        hasPrev={pagination.hasPrev}
      />
    </div>
  );
};

export default SellerPayments;
