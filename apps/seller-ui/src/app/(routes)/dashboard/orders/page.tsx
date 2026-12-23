'use client'
import React, { useMemo, useState } from 'react'
import {
  useReactTable,
  getCoreRowModel,
  flexRender
} from "@tanstack/react-table"
import { useQuery } from '@tanstack/react-query'
import axiosInstance from 'apps/seller-ui/src/utils/axiosInstance'
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";
import Pagination from 'apps/seller-ui/src/shared/components/pagination/Pagination'
import FilterControls from 'apps/seller-ui/src/shared/components/filters/FilterControls'
import { usePaginationAndFilters } from 'apps/seller-ui/src/hooks/usePaginationAndFilters'
import { formatEgp } from "@packages/utils/currency";
import { formatDay } from "@packages/utils/date";
import { DELIVERY_STATUSES } from "@packages/utils/delivery-status";
import { ORDER_HEADLINE_UNAVAILABLE, type OrderHeadlineView } from "@packages/utils/order-headline";
import { ORDER_STATUSES, orderStatusLabel } from "@packages/utils/order-status";
import { shortOrderId } from "apps/seller-ui/src/shared/utils/short-order-id";
import { HeadlineSentences } from "apps/seller-ui/src/shared/components/order-headline-sentences";
import { readStateHasAnswer, readStateOf } from "@packages/utils/query-read-state";
import { ordersEmptyArmOf } from "apps/seller-ui/src/shared/utils/orders-empty-arm";

// The items on an order that carry personalization, which is what the row's panel prints and what
// the "View" column used to open a modal for.
const personalizedItems = (order: any): any[] =>
  (order.items ?? []).filter(
    (item: any) => item.personalizationData && Object.keys(item.personalizationData).length > 0
  )

const ORDER_SORT_OPTIONS = [
  { value: "createdAt", label: "Date Created" },
  { value: "total", label: "Total" },
  // Status and delivery status group the rows by the column the seller is
  // looking at. The handler orders them by the stored string, so the groups come
  // out in the order those strings sort in rather than in lifecycle order, but
  // every row of a status lands together, which is what the sort is for.
  { value: "status", label: "Status" },
  { value: "deliveryStatus", label: "Delivery Status" },
];


const fetchOrders = async (queryString: string) => {
  const res = await axiosInstance.get(`/order/api/get-seller-orders?${queryString}`)
  return res.data
}

const OrdersTable = () => {
  // Which row is open. One at a time: the row's own panel is where the columns that do not fit
  // at 390 live, and two open panels on a phone-length page is a list a seller scrolls past twice.
  const [openRowId, setOpenRowId] = useState<string | null>(null)
  // One handler for the row and for the band under it. They are one row to a reader - the band is
  // drawn as part of it and carries the sentence the row exists to show - so a click that lands on
  // the sentence has to do what a click on the row does, or the list has a dead strip across it.
  const toggleOpenRow = (id: string) => setOpenRowId(openRowId === id ? null : id)

  const {
    limit,
    search,
    setSearch,
    sortBy,
    setSortBy,
    sortOrder,
    setSortOrder,
    queryString,
    clearFilters,
    clearControls,
    setPage,
    setLimit,
    filters,
    setFilter,
  } = usePaginationAndFilters({
    defaultLimit: 10,
    defaultSortBy: 'createdAt',
    defaultSortOrder: 'desc',
    additionalFilters: {
      status: 'all',
      deliveryStatus: 'all',
    },
  })

  // `fetchStatus` is the field that makes a paused read visible: `isLoading` is
  // `isPending && isFetching`, so it is false for a read that has been paused with nothing behind
  // it, and the empty arm under it then states a fact the read has not earned. The rule and its
  // five answers live in one module so the next page cannot invent its own guard.
  const { data, isLoading, isError, fetchStatus } = useQuery({
    queryKey: ["seller-orders", queryString],
    queryFn: () => fetchOrders(queryString),
    staleTime: 1000 * 60 * 5
  })

  const orders = data?.orders || []
  // Data present is an answer whatever the fetch is doing, so a refetch that pauses over a list the
  // seller already has stays `settled`; only a read with nothing behind it can be `paused`.
  const ordersState = readStateOf({ data, isLoading, isError, fetchStatus }, (d: any) => !(d?.orders?.length))
  const pagination = data?.pagination || { total: 0, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false }

  const columns = useMemo(() => [
    {
      accessorKey: "id",
      header: "Order ID",
      meta: { cellClass: "text-left whitespace-nowrap" },
      cell: ({ row }: any) => (
        <span className="text-gray-900 text-sm truncate">
          {shortOrderId(row.original)}
        </span>
      ),
    },
    {
      id: "orderHeadline",
      header: "Order status",
      meta: { cellClass: "text-left" },
      cell: ({ row }: any) => {
        const headline: OrderHeadlineView = row.original.orderHeadline ?? ORDER_HEADLINE_UNAVAILABLE;
        return (
          <div data-testid="order-headline" className="whitespace-normal break-words text-left text-gray-900">
            <p className="font-semibold">{headline.label}</p>
            {/* The label only, at every width. The sentence this headline carries cannot fit here, and
                the numbers say it twice. While the sentence was in it, this cell measured 86px at 1024,
                130px at 1280, 158px at 1440 and 242px at 1920 - eight and twelve lines of three or four
                words. Holding the label alone it measures 84, 155, 187 and 283 at the same widths, and
                the sentence needs 785. Bounding it there produced a fragment and leaving it unbounded a
                ribbon, so it prints on the row's own band instead, where it has the table's width:
                measured in the dashboard at dpr 2, over the real list with one order and no long
                neighbour content, at 1280 with the 280px sidebar the table is 934 and the band spans
                it. The component measured on its own, with no sidebar, is 1214 - 934 plus 280, the same
                table in two frames. */}
          </div>
        );
      },
    },
    {
      accessorKey: "user.name",
      header: "Buyer",
      meta: { cellClass: "hidden md:table-cell whitespace-nowrap" },
      cell: ({ row }: any) => (
        <div className="flex items-center space-x-2">
          {row.original.user?.avatar?.url && (
            <img
              src={row.original.user.avatar.url}
              alt={row.original.user.name}
              className="w-6 h-6 rounded-full object-cover"
            />
          )}
          {/* Row 1819: an absence, not a kind of buyer. `orders.userId` is a
              required column, so there is no guest checkout for this word to
              mean: a missing `user` here is a buyer row that did not resolve,
              and "Guest" told the seller a category instead of a gap. The rest
              of the tree says "N/A" for a value it does not have. */}
          <span className="text-gray-900 font-[Work Sans]">
            {(row.original as any).user?.name ?? "N/A"}
          </span>
        </div>
      )
    },
    {
      accessorKey: "total",
      header: "Total",
      meta: { cellClass: "hidden md:table-cell whitespace-nowrap" },
      cell: ({ row }: any) => <span className="font-medium text-gray-900 font-[Work Sans]">{formatEgp((row.original as any).total)}</span>
    },
    // The two columns that used to stand here - the stored payment token as "Payment record",
    // and the delivery column as "Delivery" - are gone. The headline above already answers both:
    // it is folded from the order's own log, and its precedence puts a money fact over a delivery
    // step and a problem over the step it was raised on. Three answers in a row for one order is
    // the shape this row exists to remove, and the seller is the last surface that still had it.
    // The filters below still read `status` and `deliveryStatus`; those are queries, not answers.
    {
      accessorKey: "createdAt",
      header: "Date",
      meta: { cellClass: "hidden md:table-cell whitespace-nowrap" },
      cell: ({ row }: any) => {
        return (
          <span className="text-gray-700 text-sm">
            {formatDay((row.original as any).createdAt)}
          </span>
        )
      },
    },
    // Personalization and Actions used to stand here as columns, and they were the two the card
    // could not hold: at 1280 the Actions button was cut at the card's edge and both needed a
    // sideways scroll, and at 390 neither was on the card at all. A column that is only reachable
    // by scrolling is not a column on a phone. Both live in the row's own panel now, behind one
    // affordance that is on the card at every width.
    {
      id: "rowActions",
      // Labelled for a screen reader rather than blank: every other column has a name, and an
      // empty header cell is a gap in the header band that says nothing to anyone.
      header: () => <span className="sr-only">Row details</span>,
      meta: { cellClass: "text-right whitespace-nowrap" },
      cell: ({ row }: any) => {
        const open = openRowId === row.original.id;
        return (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`order-panel-${row.original.id}`}
            aria-label={open ? "Hide order details" : "Show order details"}
            data-testid="row-affordance"
            onClick={(event) => {
              // The row toggles too, so this must not toggle twice.
              event.stopPropagation();
              setOpenRowId(open ? null : row.original.id);
            }}
            className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-orange-200 text-orange-600 hover:bg-orange-50 font-[Work Sans]"
          >
            <svg
              className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
          </button>
        );
      },
    },
  ], [openRowId])

  // Widths, per column, and which of them are on the card at a phone's width. Buyer, Total and Date
  // are hidden below md and printed in the row's panel instead: a column that only exists past a
  // sideways scroll is not on the card, and the seller reading a phone gets those three by opening
  // the row rather than by dragging the table.
  // Each column carries its own classes, because the table derives an id from the accessor and a
  // key that depends on that spelling is a rule nobody can read. The three money and identity
  // columns are hidden below md and printed in the row's panel instead: a column that only exists
  // past a sideways scroll is not on the card.
  const cellClass = (column: any): string => column?.columnDef?.meta?.cellClass ?? "text-center";

  // What the empty arm says, and what its button clears, decided from the controls the seller has
  // actually set - the same `filters` object FilterControls renders, so a filter added to that set is
  // counted here without an edit. `orders-empty-arm.ts` owns the sentences and says why the shop
  // sentence is held to "nothing is active at all".
  const emptyArm = ordersEmptyArmOf(search, filters)

  const table = useReactTable({
    data: orders,
    columns,
    getCoreRowModel: getCoreRowModel(),
  })

  return (
    <div className="min-h-screen bg-[#F4F2EF]" style={{ backgroundImage: 'url("https://ik.imagekit.io/w7lwh7wre/wood-texture.jpg?updatedAt=1754240423756")', backgroundSize: 'cover', backgroundAttachment: 'fixed' }}>
      <div className="mx-auto w-full px-4 sm:px-6 lg:px-8 py-8">
        <div className="flex justify-between items-center mb-8">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 font-[Poppins]">Orders Management</h1>
            <p className="text-lg text-gray-600 mt-2 font-[Work Sans]">Manage and track all your orders</p>
          </div>
          <div className="bg-white px-4 py-2 rounded-full border border-gray-200 shadow-sm shrink-0">
            <span className="whitespace-nowrap text-sm font-medium text-gray-700 font-[Work Sans]">{pagination.total} {pagination.total === 1 ? 'order' : 'orders'}</span>
          </div>
        </div>

        <FilterControls
          searchValue={search}
          onSearchChange={setSearch}
          sortBy={sortBy}
          sortOptions={ORDER_SORT_OPTIONS}
          onSortChange={setSortBy}
          sortOrder={sortOrder}
          onSortOrderChange={setSortOrder}
          filters={{
            status: {
              value: filters.status,
              onChange: (value) => setFilter('status', value),
              // Every word an order can hold, from the same list the API accepts -
              // except abandoned. The lifecycle sweep soft-deletes abandoned
              // orders and this list reads isDeleted:false, so that option would
              // be empty except in the minutes before the sweep runs. The API
              // still accepts it; the dropdown does not offer a filter that is
              // almost always empty.
              options: [
                { value: 'all', label: 'All Status' },
                ...ORDER_STATUSES.filter((status) => status !== 'abandoned').map((status) => ({
                  value: status,
                  label: orderStatusLabel(status),
                })),
              ],
            },
            deliveryStatus: {
              value: filters.deliveryStatus,
              onChange: (value) => setFilter('deliveryStatus', value),
              // The words an order can hold, from the same list the API accepts.
              // "Processing" was offered here and no order has ever held it, so
              // that option returned nothing however many orders the seller had.
              options: [
                { value: 'all', label: 'All Delivery Status' },
                ...DELIVERY_STATUSES.map((status) => ({ value: status, label: status })),
              ],
            },
          }}
          onClearFilters={clearFilters}
          placeholder="Search orders by ID or buyer name..."
        />

        <div className="bg-white rounded-2xl border border-orange-100 overflow-hidden shadow-lg">
        <Table>
          <TableHeader>
            <TableRow className="bg-orange-50/50">
              {table.getHeaderGroups().map(headerGroup => (
                headerGroup.headers.map(header => (
                  <TableHead
                    key={header.id}
                    className={`${cellClass(header.column)} font-semibold text-gray-800 font-[Poppins]`}
                  >
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {ordersState === "reading" ? (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-orange-500" />
                    <span className="text-gray-600 font-[Work Sans]">Loading orders...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : ordersState === "paused" ? (
              <TableRow>
                <TableCell
                  colSpan={table.getVisibleLeafColumns().length}
                  className="text-center py-12 text-gray-600"
                >
                  Your orders have not been read yet. They are read again when the connection comes
                  back.
                </TableCell>
              </TableRow>
            ) : ordersState === "failed" ? (
              <TableRow>
                <TableCell
                  colSpan={table.getVisibleLeafColumns().length}
                  className="text-center py-12 text-gray-600"
                >
                  Your orders could not be loaded. Try again in a moment.
                </TableCell>
              </TableRow>
            ) : readStateHasAnswer(ordersState) && table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center">
                      <svg className="w-8 h-8 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                      </svg>
                    </div>
                    {emptyArm.kind !== "shop" ? (
                      // An empty list under a control is not an empty shop, and the two sentences
                      // are not interchangeable: the shop sentence tells a seller whose order is
                      // one search away that they have no orders. This arm names what emptied the
                      // list and clears exactly that - never a control the seller did not set.
                      <div className="text-center">
                        <p className="text-gray-600 font-semibold font-[Work Sans]">{emptyArm.sentence}</p>
                        <Button variant="outline" size="sm" onClick={() => clearControls(emptyArm.clears)} className="mt-3">
                          {emptyArm.action}
                        </Button>
                      </div>
                    ) : (
                      <div className="text-center">
                        <p className="text-gray-600 font-semibold font-[Work Sans]">No orders found</p>
                        <p className="text-sm text-gray-500 font-[Work Sans]">Orders will appear here when customers place them</p>
                      </div>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map(row => (
                <React.Fragment key={row.id}>
                  {/* The row opens on a click, so a drag across it must not paint a text selection:
                      press on the order id and move, and half the row came up highlighted, which
                      reads as the row having been picked and then does nothing on release.
                      select-none is this row's own styling; the panel below stays selectable,
                      because the personalization in it is what a seller copies out. */}
                  <TableRow
                    // The open row says it is open, and so does the band under it: the two are one
                    // row to a reader and the tint is the picture of that state, not the state.
                    data-open={openRowId === (row.original as { id: string }).id ? "true" : undefined}
                    aria-expanded={openRowId === (row.original as { id: string }).id}
                    className={`cursor-pointer select-none transition-colors ${
                      openRowId === (row.original as any).id
                        ? "bg-orange-50/60 hover:bg-orange-50/60"
                        : "hover:bg-orange-50/30"
                    }`}
                    onClick={() => toggleOpenRow((row.original as any).id)}
                  >
                    {row.getVisibleCells().map(cell => (
                      <TableCell
                        key={cell.id}
                        className={`${cellClass(cell.column)} align-top font-[Work Sans]`}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                  {(() => {
                    const headline: OrderHeadlineView =
                      (row.original as any).orderHeadline ?? ORDER_HEADLINE_UNAVAILABLE;
                    if (!headline.sentence && !headline.refundDetail) return null;
                    return (
                      // The row's own band, at every width. Below md it carries the value, the age
                      // and the money sentence, because those columns are gone there; from md up the
                      // value and the age have columns again and only the sentence lives here - the
                      // one thing the table has no column wide enough to hold. It is part of the row
                      // to a reader, so it carries the row's own click handler: a strip across every
                      // row that does nothing when clicked reads as a broken list.
                      <TableRow
                        data-open={openRowId === (row.original as { id: string }).id ? "true" : undefined}
                        // The band is the row's own click target, so it tints like the row does in
                        // both states - the pair below is the row's own pair, hover included,
                        // because a hover rule beats a plain background utility: an open band that
                        // pinned only the background went back to 30 per cent under the pointer
                        // while the open row above it stayed at 60. It used to answer the pointer
                        // with `hover:bg-transparent`, a strip that invites a click and then does
                        // not move. And it is the one line a seller copies - the buyer's sentence -
                        // so it is not `select-none`; the row above keeps it, for the drag across
                        // the order id that the comment there explains.
                        className={`cursor-pointer transition-colors ${
                          openRowId === (row.original as any).id
                            ? "bg-orange-50/60 hover:bg-orange-50/60"
                            : "hover:bg-orange-50/30"
                        }`}
                        onClick={() => {
                          // The mouseup that ends a drag-select over the buyer's sentence also
                          // dispatches a click on this band, and that click closed the panel holding
                          // the line the seller was copying. A live selection is not a click on the
                          // row, so it is not a toggle.
                          if (window.getSelection()?.toString()) return;
                          toggleOpenRow((row.original as any).id);
                        }}
                      >
                        <TableCell
                          colSpan={table.getVisibleLeafColumns().length}
                          className="pt-0 pb-3 text-left align-top font-[Work Sans]"
                        >
                          {/* What a seller scans a list for: what it is worth and how long it has
                              sat. Both have columns from md up and neither has one below it, so this
                              line is drawn only where the columns are gone - printed rather than put
                              behind the affordance, because a row that has to be opened to learn its
                              value and its age turns a scan into a serial read. */}
                          <p className="mb-2 text-sm text-gray-700 md:hidden" data-testid="row-value-and-age">
                            {formatEgp((row.original as any).total)}
                            <span className="mx-1 text-gray-400">·</span>
                            {formatDay((row.original as any).createdAt)}
                          </p>
                          <HeadlineSentences headline={headline} />
                        </TableCell>
                      </TableRow>
                    );
                  })()}
                  {openRowId === row.original.id && (
                    <TableRow
                      id={`order-panel-${row.original.id}`}
                      className="bg-orange-50/40 hover:bg-orange-50/40"
                    >
                      <TableCell
                        colSpan={table.getVisibleLeafColumns().length}
                        className="text-left align-top font-[Work Sans]"
                      >
                        {/* The three columns this width does not have room for. */}
                        {/* The buyer only: value and age are on the row's own line, where a scan
                            finds them without opening anything. */}
                        <dl className="mb-3 grid grid-cols-2 gap-x-4 gap-y-1 text-sm md:hidden">
                          <dt className="text-gray-500">Buyer</dt>
                          <dd className="text-gray-900">{(row.original as any).user?.name ?? "N/A"}</dd>
                        </dl>
                        <p className="text-sm font-medium text-gray-700">Personalization</p>
                        {personalizedItems(row.original as any).length === 0 ? (
                          <p className="mt-1 text-sm text-gray-500">None on this order.</p>
                        ) : (
                          personalizedItems(row.original as any).map((item: any, index: number) => (
                            // Read-only content: a rounded, white, bordered box holding grey text
                            // reads as a field with something typed in it, and a seller's instinct
                            // on seeing a field is to click into it. An accent bar and a tint say
                            // "this is a record", and the labels carry the structure instead of a
                            // container.
                            <div
                              key={index}
                              className="mt-2 border-l-2 border-orange-300 bg-orange-50/50 py-1 pl-3"
                            >
                              {item.personalizationData?.instructions && (
                                <>
                                  <p className="text-xs font-medium uppercase tracking-wide text-gray-500">
                                    Instructions given to the customer
                                  </p>
                                  <p className="text-sm text-gray-900">
                                    {item.personalizationData.instructions}
                                  </p>
                                </>
                              )}
                              <p className="mt-1 text-xs font-medium uppercase tracking-wide text-gray-500">
                                Customer&apos;s details
                              </p>
                              <p className="break-words text-sm text-gray-900">
                                {item.personalizationData?.text || "No personalization text provided"}
                              </p>
                            </div>
                          ))
                        )}
                        {/* Filled, and 40px tall: it is the only action in the panel now, and it
                            was a 22px ghost outline that read as the least important thing here. */}
                        <Button
                          variant="outline"
                          size="sm"
                          className="mt-3 min-h-10 border-transparent bg-orange-600 px-4 text-white hover:bg-orange-700 hover:text-white rounded-full font-[Work Sans] font-medium"
                          onClick={() => (window.location.href = `/order/${row.original.id}`)}
                        >
                          Update Status
                        </Button>
                      </TableCell>
                    </TableRow>
                  )}
                </React.Fragment>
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

    </div>
  )
}

export default OrdersTable
