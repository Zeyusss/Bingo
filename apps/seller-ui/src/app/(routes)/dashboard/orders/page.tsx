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
import { DELIVERY_STATUSES, deliveryClassOf } from "@packages/utils/delivery-status";
import { ORDER_HEADLINE_UNAVAILABLE, type OrderHeadlineView } from "@packages/utils/order-headline";
import { ORDER_STATUSES, orderStatusLabel } from "@packages/utils/order-status";
import { shortOrderId } from "apps/seller-ui/src/shared/utils/short-order-id";

const fetchOrders = async (queryString: string) => {
  const res = await axiosInstance.get(`/order/api/get-seller-orders?${queryString}`)
  return res.data
}

const OrdersTable = () => {
  const [personalizationModal, setPersonalizationModal] = useState({
    isOpen: false,
    data: null as any
  })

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

  const { data, isLoading } = useQuery({
    queryKey: ["seller-orders", queryString],
    queryFn: () => fetchOrders(queryString),
    staleTime: 1000 * 60 * 5
  })

  const orders = data?.orders || []
  const pagination = data?.pagination || { total: 0, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false }

  const columns = useMemo(() => [
    {
      accessorKey: "id",
      header: "Order ID",
      cell: ({ row }: any) => (
        <span className="text-gray-900 text-sm truncate">
          #{shortOrderId(row.original.id)}
        </span>
      ),
    },
    {
      id: "orderHeadline",
      header: "Order status",
      cell: ({ row }: any) => {
        const headline: OrderHeadlineView = row.original.orderHeadline ?? ORDER_HEADLINE_UNAVAILABLE;
        return (
          <div data-testid="order-headline" className="min-w-[14rem] lg:min-w-[22rem] whitespace-normal text-left text-gray-900">
            <p className="font-semibold">{headline.label}</p>
            {headline.sentence && (
              <p className="mt-1 text-sm text-gray-600">
                {headline.buyerUpdate && <><span className="text-xs font-medium">Buyer update:</span>{" "}</>}
                <span data-testid="order-headline-sentence">{headline.sentence}</span>
              </p>
            )}
            {headline.refundDetail && (
              <p className="mt-1 text-sm text-gray-600">
                {headline.refundDetail.buyerUpdate && <><span className="text-xs font-medium">Buyer update:</span>{" "}</>}
                {headline.refundDetail.sentence}
              </p>
            )}
          </div>
        );
      },
    },
    {
      accessorKey: "user.name",
      header: "Buyer",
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
            {row.original.user?.name ?? "N/A"}
          </span>
        </div>
      )
    },
    {
      accessorKey: "total",
      header: "Total",
      cell: ({ row }: any) => <span className="font-medium text-gray-900 font-[Work Sans]">{formatEgp(row.original.total)}</span>
    },
    {
      accessorKey: "status",
      // "Status" and "Order Status" side by side named neither column for what
      // it holds: the one headed "Status" is the money, and the one headed
      // "Order Status" is the delivery. Each header now says its subject.
      header: "Payment record",
      cell: ({ row }: any) => (
        <span className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${
          row.original.status === "Paid"
            ? "bg-green-100 text-green-800"
            : "bg-yellow-100 text-yellow-800"
        }`}>
          {orderStatusLabel(row.original.status)}
        </span>
      ),
    },
    {
      accessorKey: "deliveryStatus",
      header: "Delivery",
      cell: ({ row }: any) => (
        // The colour is the shared map's answer, not a second one built here
        // (row 216): this cell had its own chain, and it disagreed with
        // DELIVERY_CLASS in three arms - Shipped purple against blue, Packed
        // yellow against indigo, Out for Delivery blue against orange - so the
        // same delivery read one way in this table and another everywhere else.
        <span className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${deliveryClassOf(row.original.deliveryStatus)}`}>
          {/* "Cancelled" in the payment column already says the order was
              cancelled; a delivery cell printing the same word beside it read
              as one fact twice. The delivery word now names what it is. */}
          {row.original.deliveryStatus === "Cancelled"
            ? "Delivery cancelled"
            : row.original.deliveryStatus}
        </span>
      ),
    },
    {
      accessorKey: "createdAt",
      header: "Date",
      cell: ({ row }: any) => {
        return (
          <span className="text-gray-700 text-sm">
            {formatDay(row.original.createdAt)}
          </span>
        )
      },
    },
    {
      header: "Personalization",
      cell: ({ row }: any) => {
        const hasPersonalization = row.original.items?.some((item: any) => 
          item.personalizationData && Object.keys(item.personalizationData).length > 0
        );
        
        return hasPersonalization ? (
          <Button
            variant="outline"
            size="sm"
            className="text-blue-600 hover:text-blue-800 border-blue-200 hover:bg-blue-50 rounded-full font-[Work Sans] font-medium"
            onClick={() => setPersonalizationModal({
              isOpen: true,
              data: row.original.items.filter((item: any) => 
                item.personalizationData && Object.keys(item.personalizationData).length > 0
              )
            })}
          >
            View
          </Button>
        ) : (
          <span className="text-gray-500 text-sm">None</span>
        );
      },
    },
    {
      header: "Actions",
      cell: ({ row }: any) => (
        <Button
          variant="outline"
          size="sm"
          className="text-orange-600 hover:text-orange-800 border-orange-200 hover:bg-orange-50 rounded-full font-[Work Sans] font-medium"
          onClick={() => (window.location.href = `/order/${row.original.id}`)}
        >
          Update Status
        </Button>
      ),
    },
  ], [])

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
          <div className="bg-white px-4 py-2 rounded-full border border-gray-200 shadow-sm">
            <span className="text-sm font-medium text-gray-700 font-[Work Sans]">{pagination.total} {pagination.total === 1 ? 'order' : 'orders'}</span>
          </div>
        </div>

        <FilterControls
          searchValue={search}
          onSearchChange={setSearch}
          sortBy={sortBy}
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
                    className={`${header.column.id === "orderHeadline" ? "text-left" : "text-center"} font-semibold text-gray-800 font-[Poppins]`}
                  >
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-orange-500" />
                    <span className="text-gray-600 font-[Work Sans]">Loading orders...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={table.getVisibleLeafColumns().length} className="text-center py-12">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center">
                      <svg className="w-8 h-8 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                      </svg>
                    </div>
                    <div className="text-center">
                      <p className="text-gray-600 font-semibold font-[Work Sans]">No orders found</p>
                      <p className="text-sm text-gray-500 font-[Work Sans]">Orders will appear here when customers place them</p>
                    </div>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map(row => (
                <TableRow key={row.id} className="hover:bg-orange-50/30 transition-colors">
                  {row.getVisibleCells().map(cell => (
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

      {/* Product Personalization Modal */}
      {personalizationModal.isOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-2xl border border-orange-100 shadow-2xl max-w-2xl w-full mx-4 max-h-[80vh] overflow-hidden">
            {/* Modal Header */}
            <div className="px-6 py-4 border-b border-orange-100 bg-orange-50">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold text-gray-900 font-[Poppins]">
                  Product Personalization Details
                </h3>
                <button
                  onClick={() => setPersonalizationModal({ isOpen: false, data: null })}
                  className="text-gray-400 hover:text-gray-600 transition-colors"
                >
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="px-6 py-4 max-h-96 overflow-y-auto">
              {personalizationModal.data && personalizationModal.data.length > 0 ? (
                <div className="space-y-4">
                  {personalizationModal.data.map((item: any, index: number) => (
                    <div key={index} className="p-4 border border-gray-200 rounded-lg bg-gray-50">
                      <h4 className="font-semibold text-gray-900 mb-2 font-[Work Sans]">
                        Product Item #{index + 1}
                      </h4>
                      
                      {/* Display personalization instructions if available */}
                      {item.personalizationData?.instructions && (
                        <div className="mb-3">
                          <p className="text-sm font-medium text-gray-700 mb-1">Instructions provided to customer:</p>
                          <p className="text-sm text-gray-600 bg-white p-2 rounded border-l-4 border-orange-400">
                            {item.personalizationData.instructions}
                          </p>
                        </div>
                      )}
                      
                      {/* Display customer's personalization text */}
                      <div>
                        <p className="text-sm font-medium text-gray-700 mb-1">Customer's personalization details:</p>
                        <div className="bg-white p-3 rounded border">
                          <p className="text-gray-900 font-[Work Sans]">
                            {item.personalizationData?.text || 'No personalization text provided'}
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-center py-8">
                  <p className="text-gray-500 font-[Work Sans]">No personalization data found</p>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-6 py-4 border-t border-orange-100 bg-gray-50">
              <div className="flex justify-end">
                <Button
                  variant="outline"
                  onClick={() => setPersonalizationModal({ isOpen: false, data: null })}
                  className="text-gray-600 hover:text-gray-800 border-gray-300 hover:bg-gray-100 font-[Work Sans]"
                >
                  Close
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default OrdersTable
