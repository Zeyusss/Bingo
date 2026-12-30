import {ColumnDef,useReactTable
,getCoreRowModel,flexRender
} from "@tanstack/react-table"
import useUserOrders from 'apps/user-ui/src/hooks/useUserOrders';
import {ArrowUpRight} from "lucide-react";
import {useRouter} from "next/navigation";
import { readableEgp } from "@packages/utils/readable-amount";
import { ORDER_HEADLINE_UNAVAILABLE, type OrderHeadlineView } from "@packages/utils/order-headline";
import { formatDay } from "@packages/utils/date";
import { orderReferenceOf } from "@packages/utils/order-number";

/**
 * The buyer's list prints the order's own headline, from the same projection the order's
 * page reads - label, sentence, and the refund detail when the server says it is a second
 * fact rather than the same one twice. Before this the list re-derived a word from `status`
 * through refundWordInsteadOfPaid, so one order could read one way in the list and another
 * way on its own page.
 *
 * The two layouts print different parts of it, on purpose. The table is a column of rows, so
 * its cell carries the label and the refund detail clamped to one line, and never the
 * explanatory sentence: printed under every label the sentence made each row a three or four
 * line paragraph, and a buyer with a long list scrolled two and a half times as far to see the
 * same orders. The phone card has the height for all of it and prints the sentence too.
 *
 * A row the server could not classify - no log rows, or kinds this build cannot read -
 * arrives without a headline, and the answer for it is the one the page gives: the same
 * constant, so the list cannot invent a second answer.
 */
const headlineOf = (order: any): OrderHeadlineView => order?.orderHeadline ?? ORDER_HEADLINE_UNAVAILABLE;

// The Date column collapses to nothing below xl, where its share goes to the other four and
// the Order cell prints the same date one line lower.
//
// Its cells stay in the row. Hiding a <td> with `hidden` removes it from the row, and the
// cells after it then fall into the wrong columns: the Actions cell took the Date column's
// zero width and its label was painted outside its own box. So the cell keeps its place with
// no padding, and only the content inside it is hidden.
const cellClassOf = (columnId: string): string =>
    columnId === "createdAt" ? " p-0 xl:px-2 xl:py-2" : " px-2 py-2";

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
            //
            // Below xl the date moves under it. The card the table sits in gives it 414px at
            // 1024, and five columns do not fit in that: the Date column's own minimum is
            // 71px of text plus its padding, and taking it out of the row is cheaper than
            // squeezing the four that are left. It is the same value, from the same helper,
            // printed one line lower - not a second reading of the order.
            cell : (info:any) => (
                <div className='flex flex-col'>
                    <span>{orderReferenceOf(info.row.original)}</span>
                    <span className='text-xs text-gray-500 xl:hidden'>{formatDay(info.row.original.createdAt)}</span>
                </div>
            ),
        },{
            accessorKey : "status",
            header : "Status",
            cell : (info:any) => {
                const headline = headlineOf(info.row.original);
                const detail = headline.refundDetail?.sentence ?? null;
                return (
                    // Named for the test that reads it: the seller's list carries the same
                    // hook on the same cell, and a cell found by its text cannot tell the
                    // headline's label from a word the cell derived itself.
                    <div className="flex flex-col" data-testid="order-list-headline">
                        {/* The label alone is a complete statement - "Refund by hand",
                            "Checking your refund", "Payment disputed" - and it is what the
                            row is for. It wraps rather than pushing the column wider: a cell
                            that sets the table's minimum width takes the room from the Actions
                            column, which is what clipped "Track Order" to a sliver. */}
                        <span title={headline.label}>{headline.label}</span>
                        {detail && (
                            // One line, ellipsised. The chargeback sentence is longer than any
                            // column should be, and the whole of it is on the order's own page
                            // and on the card below, so nothing is lost by cutting it here.
                            <span className="truncate text-xs text-gray-600" title={detail}>
                                {detail}
                            </span>
                        )}
                    </div>
                );
            },
        },{
            accessorKey:"total",
            header: "Total (EGP)",
            // The column is a share of the card, not a fixed width, so at the narrow end the
            // amount wraps inside its own cell. It used to be nowrap: under a fixed layout a
            // nowrap cell cannot grow and cannot break, so at 1024 the amount left its cell and
            // printed against the date with no gap at all - "1,250.50 EGP2 Dec 2026".
            // The desktop cell reads the same rule as the phone card below it: this column is
            // where a buyer reads the total on a wide screen, and it handed `1e308` straight to
            // the formatter - 414 characters of digits in a cell declared at 25% of the table.
            cell : (info:any) => <span className="break-words">{readableEgp(info.getValue())}</span>,

        },
        {
            accessorKey: "createdAt",
            // The header's word is hidden rather than the header cell, for the reason above.
            header : () => <span className='hidden xl:inline'>Date</span>,
            // Shown from xl only, where the card gives the table 542px and this column's 18%
            // is 97px against a 71px date. Below that the date is printed under the order
            // number instead of being squeezed into a column of its own - see the Order cell.
            // One line while it is here, so a date cannot stack into three.
            cell : (info:any) => <span className="hidden whitespace-nowrap xl:inline">{formatDay(info.getValue())}</span>
        },{
            id:"actions",
            header : "Actions",
            cell: ({row})=>(
                <button
                onClick={()=>router.push(`/order/${row.original.id}`)}
                // No nowrap: at the narrow end this column is 79px and the label is 78, and a
                // label that cannot break leaves the cell instead of taking a second line.
                className='text-blue-600 hover:underline text-xs flex items-center gap-1'
                >
                {/* "Track" alone below xl: this column is 23% of a 414px table at 1024, and
                    "Track Order" plus the arrow is 78px of a 72px cell - which is a cell
                    spilling into the one beside it, the defect this pass is fixing. */}
                <span className='xl:hidden'>Track</span>
                <span className='hidden xl:inline'>Track Order</span>
                <ArrowUpRight className='w-3 h-3 shrink-0'/>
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
            const headline = headlineOf(order);
            const second = headline.refundDetail?.sentence ?? null;
            return (
                <div key={row.id} className='border border-gray-200 rounded-md p-3 flex flex-col gap-1 text-sm' data-testid="order-list-card">
                    <div className='flex items-center justify-between'>
                        <span className='font-semibold text-gray-700'>Order {orderReferenceOf(order)}</span>
                        <span className='text-xs text-gray-500'>{formatDay(order.createdAt)}</span>
                    </div>
                    <div className='flex items-center justify-between'>
                        <span>{headline.label}</span>
                        <span className='font-medium'>{readableEgp(order.total)}</span>
                    </div>
                    {headline.sentence && (
                        <span className='text-xs text-gray-600'>{headline.sentence}</span>
                    )}
                    {second && second !== headline.sentence && (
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
    {/* A fixed layout with declared columns, not the browser's auto layout. Under auto
        layout the table's width is its columns' minimum widths added up, so the status
        cell's content decided the table's width: the clamped refund detail pushed it past
        the profile card at 1280 and the Actions column was clipped to a sliver. Declared
        columns put the table at the card's width by construction, and the two flexible
        cells - the status label and the detail - truncate or wrap inside it instead. The
        five widths add up to the 574px the card gives the table at 1280; a wider card
        spreads the extra width across them. */}
    <table className='w-full table-fixed text-sm border-collapse'>
    {/* Percentages, not lengths: they add up to the table's own width at any card width,
        so the columns cannot push it past its container. Lengths summing to the card's
        width today would overflow it the moment the card is narrower - which is exactly
        how this arrived the first time. Padding is 8px a side rather than 12 for the same
        reason at a smaller scale: five columns at 540px do not fit with 120px of the width
        spent on padding, and the 40px it frees is what keeps the status label on one line
        at 1280 instead of two. */}
    <colgroup>
    <col className='w-[22%] xl:w-[16%]' />
    <col className='w-[34%] xl:w-[26%]' />
    <col className='w-[25%] xl:w-[20%]' />
    {/* Zero below xl, where the cells in it are not rendered and the date prints under the
        order number. Its share is given to the other four rather than left unallocated: the
        five shares add up to 100% at both breakpoints, so every column has a box of its own.
        Left over, the share became space the browser put past the last column, and the
        Actions cell measured 0px wide with its label painted outside it. */}
    <col className='w-0 xl:w-[19%]' />
    <col className='w-[19%]' />
    </colgroup>
    <thead>
{table.getHeaderGroups().map((headerGroup)=>(
    <tr
    key={headerGroup.id}
    className='border-b border-b-gray-200 text-left'
    >
    {headerGroup.headers.map((header)=>(
        <th
        key={header.id}
        className={`${cellClassOf(header.column.id)} font-semibold text-gray-700`}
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
                className={cellClassOf(cell.column.id)}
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
