import React from 'react'
import {ColumnDef,useReactTable
,getCoreRowModel,flexRender
} from "@tanstack/react-table"
import {useQuery} from "@tanstack/react-query";
import axiosInstance from 'apps/user-ui/src/utils/axiosInstance';
import {ArrowUpRight} from "lucide-react";
import {useRouter} from "next/navigation";
import { formatEgp } from "@packages/utils/currency";
import { refundLabel, refundStatusOf } from "apps/user-ui/src/shared/refund-status";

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
                const refund = refundStatusOf(order);
                return (
                    <div className="flex flex-col gap-0.5">
                        <span>{info.getValue()}</span>
                        {refund && (
                            <span className="text-xs text-gray-600">{refundLabel(refund)}</span>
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
    <div className='overflow-x-auto'>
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
    )
}

export default OrdersTable
