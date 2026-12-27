import {X} from "lucide-react";
import { LAYER } from "@packages/utils/layers";

const DeleteDiscountCodeModal = ({discount,onClose,onConfirm}: {discount:any; onClose:()=> void; onConfirm?:any})=>{
    
    return(
    <div className='fixed top-0 left-0 w-full h-full bg-black bg-opacity-50 flex items-center justify-center' style={{ zIndex: LAYER.modal }}>
    <div className='bg-gray-800 p-6 rounded-lg w-[450px] shadow-lg'>
    {/* Header */}
    <div className='flex justify-between items-center border-b border-gray-700 pb-3'>
    <h3 className="text-xl text-white">Delete Discount Code</h3>
    <button onClick={onClose} className="text-gray-400 hover:text-white">
    <X size={22}/>
    </button>
    </div>
    {/* Warning Message */}
    <p className="text-gray-300 mt-4">
        Are you sure you want to delete{" "}
        <span className="font-semibold text-white">
            {discount.public_name}
        </span>
        ?
        <br />{" "}
        {/* What actually happens, because the old sentence did not say it. The route hard-deletes
            a code nothing references and deactivates one that redemptions, allowances, claims or
            orders hold (discounts.ts:310-352), and a deactivated code stops working - the seller's
            own list stops showing it for the same reason (discounts.ts:214-220). So the codes
            already shared are what the seller is deciding about, not the row. The clause is styled
            rather than written in markdown: it used to be the literal string `**cannot be undone**`
            and nothing on this surface renders markdown, so the asterisks were the sentence. */}
        Codes already shared will stop working.{" "}
        <span className="text-red-400">This cannot be undone.</span>
    </p>
    {/* action buttons */}
    <div className="flex justify-end gap-3 mt-6">
        <button 
        onClick={onClose}
        className="bg-gray-600 hover:bg-gray-700 px-4 py-2 rounded-md text-white transition"
        >
        Cancel
        </button>
        <button
        onClick={onConfirm}
        className="bg-red-600 hover:bg-red-700 px-4 py-2 text-white transition"
        >
        Delete
        </button>

    </div>
    </div>
    </div>
    )
    
}

export default DeleteDiscountCodeModal;