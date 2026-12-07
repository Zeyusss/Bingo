import {ColumnDef,useReactTable
,getCoreRowModel,flexRender
} from "@tanstack/react-table"
import {useQuery} from "@tanstack/react-query";
import axiosInstance from 'apps/user-ui/src/utils/axiosInstance';
import {ArrowUpRight} from "lucide-react";
import {useRouter} from "next/navigation";
import { formatEgp } from "@packages/utils/currency";
import { caseRefusedLabel, refundLabel, refundStatusOf } from "apps/user-ui/src/shared/refund-status";

// The refund words for a row: the order's own refund state when it has one, and
// the failed case's label when it has none. A case's automatic refund can fail
// while the order still reads Paid, and the payload carries that as `refundFailed`
// rather than as a refund status, so a row with only that flag used to print
// nothing here while its own page printed the sentence.
const refundWordsFor = (order: any): string | null => {
    // A case on this order decided that no refund is owed. That is the answer,
    // whatever the order's own status still says: the statuses are written by other
    // paths that know nothing about the decision, and the decision does not clear
    // them, so without this the list kept a refund label the decision refused.
    const refused = caseRefusedLabel(order);
    if (refused) return refused;
    const refund = refundStatusOf(order);
    if (refund) return refundLabel(refund);
    return order?.refundFailed === true ? refundLabel("failed") : null;
};

const OrdersTable = () => {
    const router = useRouter();
    const {data,isLoading} = useQuery({
        queryKey : ["user-orders"],
        queryFn : async ()=> {
            const res = await axiosInstance.get(`/order/api/get-user-orders`);
            return res.data.orders;
        }
    })

    const columns : ColumnDef<any>[] = [
        {
            accessorKey :"id",
            header : "Order Id",
            cell : (info:any) => info.getValue()?.slice(-6),
        },{
            accessorKey : "status",
            header : "Status",
            cell : (info:any) => {
                const order = info.row.original;
                const refundWords = refundWordsFor(order);
                return (
                    <div className="flex flex-col gap-0.5">
                        <span>{info.getValue()}</span>
                        {refundWords && (
                            <span className="text-xs text-gray-600">{refundWords}</span>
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
            cell : (info:any) => new Date(info.getValue())?.toLocaleDateString()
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
            return (
                <div key={row.id} className='border border-gray-200 rounded-md p-3 flex flex-col gap-1 text-sm'>
                    <div className='flex items-center justify-between'>
                        <span className='font-semibold text-gray-700'>Order #{order.id?.slice(-6)}</span>
                        <span className='text-xs text-gray-500'>{new Date(order.createdAt)?.toLocaleDateString()}</span>
                    </div>
                    <div className='flex items-center justify-between'>
                        <span>{order.status}</span>
                        <span className='font-medium'>{formatEgp(order.total)}</span>
                    </div>
                    {refundWords && (
                        <span className='text-xs text-gray-600'>{refundWords}</span>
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
