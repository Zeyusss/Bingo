import { useQuery } from "@tanstack/react-query";
import axiosInstance from "../utils/axiosInstance";

/**
 * The buyer's own orders, read once.
 *
 * Two surfaces on the profile page print this list - the three cards and the
 * recent-orders strip, then the table - and each fetched it for itself, under
 * its own key: the page through bare `axios` and the table through the app's
 * instance. So one page load was two requests for one list, and the one that fed
 * the cards was the one that could not recover a session: bare `axios` carries
 * none of what the instance gives a request - the base URL, credentials, the
 * refresh-and-retry on a 401, the CSRF retry - and it is answered by the route
 * exactly as any other unauthenticated call would be.
 *
 * One reader, one key, one request. `enabled` is the caller's, because whether
 * there is a buyer session to ask about is the caller's to know: the profile
 * page asks once it has a user, and the table it mounts is only rendered then.
 * How long the entry stays fresh is the app's default, not this file's business.
 */
export const USER_ORDERS_KEY = ["user-orders"] as const;

const useUserOrders = (enabled = true) => {
  const { data, isLoading } = useQuery({
    queryKey: USER_ORDERS_KEY,
    queryFn: async () => {
      const res = await axiosInstance.get("/order/api/get-user-orders");
      return res.data?.orders ?? [];
    },
    enabled,
    // No `staleTime` here on purpose. The one key is what makes one page load
    // one request: the second surface mounts against an entry the first already
    // filled, and freshness is the app's own default (five minutes, in
    // utils/queryConfig.ts) rather than a number chosen here. A shorter value
    // could not have been what stopped the second fetch - it was shorter than
    // the default, so it only made the list stale six times sooner.
  });

  return { orders: (data ?? []) as any[], isLoading };
};

export default useUserOrders;
