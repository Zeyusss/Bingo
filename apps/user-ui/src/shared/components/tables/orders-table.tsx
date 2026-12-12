import {ColumnDef,useReactTable
,getCoreRowModel,flexRender
} from "@tanstack/react-table"
import useUserOrders from 'apps/user-ui/src/hooks/useUserOrders';
import {ArrowUpRight} from "lucide-react";
import {useRouter} from "next/navigation";
import { formatEgp } from "@packages/utils/currency";
import { refundWordInsteadOfPaid, refundWordsFor } from "apps/user-ui/src/shared/refund-status";
import { formatDay } from "@packages/utils/date";
import { orderReferenceOf } from "@packages/utils/order-number";

// The refund words for a row come from the shared module, not from here: the
// profile card's recent-orders row prints the same words, and two lists deciding
// for themselves is how they came to disagree about one order.

// `enabled` is required rather than defaulting to true: the profile page is its only caller
// today and passes it, but a default would let the next page render this table with no session
// and ask the route anyway - silently, and exactly the state this cut exists to prevent. Required
// makes the next caller answer the question instead of inheriting an answer.
const OrdersTable = ({ enabled }: { enabled: boolean }) => {
    const router = useRouter();
    // The list comes from the same reader the profile cards use, so one page load
    // is one request and the cards and the table cannot read different answers.
    const {orders: data, isLoading} = useUserOrders(enabled)

    const columns : ColumnDef<any>[] = [
        {
            accessorKey :"id",
            header : "Order",
            // The short number, or the old six-character fragment for a row written before
            // the numbers existed: the same helper the order page and the two consoles use,
            // so one order cannot be named two ways on two screens.
            cell : (info:any) => orderReferenceOf(info.row.original),
        },{
            accessorKey : "status",
            header : "Status",
            cell : (info:any) => {
                const order = info.row.original;
                const refundWords = refundWordsFor(order);
                // A refunded row read "Paid" here with "Refund issued" underneath it: the same
                // two answers the order page had, one line apart. The word and the rule come
                // from refund-status.ts, so the list and the page cannot say different things.
                const word = refundWordInsteadOfPaid(order, order.status) ?? order.status;
                // The refund line is only printed when it is a second fact rather than the
                // same word twice.
                const second = refundWords && refundWords !== word ? refundWords : null;
                return (
                    <div className="flex flex-col gap-0.5">
                        <span>{word}</span>
                        {second && (
                            <span className="text-xs text-gray-600">{second}</span>
                        )}
                    </div>
                );
            },
        },{
            accessorKey:"total",
            header: "Total (EGP)",
            cell : (info:any) => formatEgp(info.getValue()),

        },
        {
            accessorKey: "createdAt",
            header : "Date",
            cell : (info:any) => formatDay(info.getValue())
        },{
            id:"actions",
            header : "Actions",
            cell: ({row})=>(
                <button
                onClick={()=>router.push(`/order/${row.original.id}`)}
                className='text-blue-600 hover:underline text-xs flex items-center gap-1'
                >
                Track Order <ArrowUpRight className='w-3 h-3'/>
                </button>
            )
        }
    ]
    const table = useReactTable({
        data : data || [],
        columns,
        getCoreRowModel:getCoreRowModel(),
    });
    if(isLoading)
        return <p className='text-sm text-gray-600'>Loading orders...</p>

  return (
    <>
    {/* Phone: one stacked card per order so no column is ever clipped away. */}
    <div className='flex flex-col gap-3 sm:hidden'>
        {table.getRowModel().rows.map((row)=>{
            const order = row.original;
            const refundWords = refundWordsFor(order);
            const word = refundWordInsteadOfPaid(order, order.status) ?? order.status;
            const second = refundWords && refundWords !== word ? refundWords : null;
            return (
                <div key={row.id} className='border border-gray-200 rounded-md p-3 flex flex-col gap-1 text-sm'>
                    <div className='flex items-center justify-between'>
                        <span className='font-semibold text-gray-700'>Order {orderReferenceOf(order)}</span>
                        <span className='text-xs text-gray-500'>{formatDay(order.createdAt)}</span>
                    </div>
                    <div className='flex items-center justify-between'>
                        <span>{word}</span>
                        <span className='font-medium'>{formatEgp(order.total)}</span>
                    </div>
                    {second && (
                        <span className='text-xs text-gray-600'>{second}</span>
                    )}
                    <button
                        onClick={()=>router.push(`/order/${order.id}`)}
                        className='text-blue-600 hover:underline text-xs flex items-center gap-1 self-start mt-1'
                    >
                        Track Order <ArrowUpRight className='w-3 h-3'/>
                    </button>
                </div>
            );
        })}
        {data?.length === 0 && (
            <p className='text-center h-[30vh] items-center flex justify-center'>
            No orders available yet!
            </p>
        )}
    </div>
    {/* Larger screens: the full table. */}
    <div className='overflow-x-auto hidden sm:block'>
    <table className='w-full text-sm border-collapse'>
    <thead>
{table.getHeaderGroups().map((headerGroup)=>(
    <tr
    key={headerGroup.id}
    className='border-b border-b-gray-200 text-left'
    >
    {headerGroup.headers.map((header)=>(
        <th
        key={header.id}
        className='py-2 px-3 font-semibold text-gray-700'
        >
        {flexRender(
            header.column.columnDef.header,
            header.getContext()
        )}
        </th>
    ))}
    </tr>
))}
    </thead>
    <tbody>
        {table.getRowModel().rows.map((row)=>(
            <tr
            key={row.id}
            className='border-b border-b-gray-200 hover:bg-gray-50'
            >
            {row.getVisibleCells().map((cell)=>(
                <td
                key={cell.id}
                className='py-2 px-3'
                >
                {flexRender(cell.column.columnDef.cell,cell.getContext())}
                </td>
            ))}
            </tr>
        ))}
    </tbody>
    </table>
        {data?.length === 0 && (
        <p className='text-center h-[30vh] items-center flex justify-center'>
        No orders available yet!
        </p>
    )}
    </div>
    </>
    )
}

export default OrdersTable
