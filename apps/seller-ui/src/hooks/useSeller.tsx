import { useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "../utils/axiosInstance";
import { getQueryConfig, createQueryKey } from "../utils/queryConfig";
import { useRouter } from "next/navigation";

const fetchSeller = async () => {
  try {
    const response = await axiosInstance.get("/api/logged-in-seller", {
      requestOptions: {
        priority: 'high',
        deduplicationKey: 'logged-in-seller',
        // One transport retry, not the manager's three: this call gates the whole
        // page, and a dead server turned into ten seconds of spinner before the
        // person was told anything.
        retries: 1,
      }
    });
    return response.data.seller;
  } catch (error: any) {
    // 401: signed out. 403: blocked or deleted account (isAuthenticated). Neither
    // can succeed on retry, so both mean "go to login" rather than a retry state.
    const status = error?.response?.status;
    if (status === 401 || status === 403) {
      return null;
    }
    throw error;
  }
};

interface UseSellerOptions {
  enabled?: boolean;
}

const useSeller = (options: UseSellerOptions = {}) => {
  const criticalConfig = getQueryConfig('critical');
  const queryClient = useQueryClient();
  const router = useRouter();
  
  const {
    data: seller,
    isLoading,
    isError,
    error,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: createQueryKey("seller"),
    queryFn: fetchSeller,
    ...criticalConfig,
    enabled: options.enabled !== false,
    retry: 1,
    retryDelay: 1000,
    staleTime: 1000 * 60 * 5, 
    gcTime: 1000 * 60 * 30, 
    refetchOnWindowFocus: false,
    refetchOnMount: true,
    refetchOnReconnect: true,
    meta: {
      timeout: 5000
    }
  });

  const logout = async () => {
    try {
      await axiosInstance.post("/api/logout-seller", {}, {
        withCredentials: true
      });
      
      queryClient.clear();
      
      router.push("/login");
    } catch (error) {
      console.error('Logout error:', error);
      queryClient.clear();
      router.push("/login");
    }
  };
  
  return { seller, isLoading, isError, error, isFetching, refetch, logout };
};

export default useSeller;
