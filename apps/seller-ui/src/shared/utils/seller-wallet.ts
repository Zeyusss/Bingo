import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";

/**
 * The seller's wallet, read once for the two screens that show money it holds.
 *
 * The withdrawals page reads it for the ceiling a request may not exceed; the payments page
 * reads it for the only figure on that page that is money in hand. They share the key and the
 * unwrap so one read answers both, and so neither screen can show a balance the other
 * disagrees with - the defect was a payments total that read as a balance while the wallet
 * held something smaller.
 */
export const SELLER_WALLET_QUERY_KEY = ["seller-wallet"];

export const fetchSellerWallet = async (options: { quiet?: boolean } = {}) => {
  const res = await axiosInstance.get(
    "/order/api/seller/wallet",
    options.quiet ? { requestOptions: { quiet: true } } : undefined
  );
  const body = res.data ?? {};
  // `statement` sits beside `wallet` in the body, not inside it, so unwrapping `.wallet`
  // alone threw the rows away - which is why the list under the figures stayed empty.
  return { ...(body.wallet ?? body), statement: body.statement ?? body.wallet?.statement ?? [] };
};
