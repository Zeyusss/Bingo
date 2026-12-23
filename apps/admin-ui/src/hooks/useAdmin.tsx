import {useQuery} from "@tanstack/react-query";
import axiosInstance from "../utils/axiosInstance";

let isLoggingOut = false;

export const setAdminLoggingOut = (value: boolean) => {
  isLoggingOut = value;
};

// Signed out (400/401 from the logged-in check, 403 for a demoted or blocked
// admin, or a logout in progress) versus any other failure (network, 5xx),
// which must not look like being signed out. A retry cannot fix a 403.
export const isAdminAuthFailure = (error: any): boolean => {
  if (isLoggingOut) return true;
  const status = error?.response?.status;
  return status === 400 || status === 401 || status === 403;
};

const fetchAdmin = async ()=> {
    if (isLoggingOut) {
        throw new Error('Logout in progress');
    }
    try {
        // Quiet: this runs on every screen and its failure is the hook's isError, which the
        // callers already branch on. A toast per attempt would sit over a page that has not
        // failed, and a 400/401 here is "nobody is signed in", not a server problem.
        const response = await axiosInstance.get("/api/logged-in-admin", {
          requestOptions: { quiet: true },
        });
        return response.data.user
    } catch (error: any) {
        // A 400/401 here just means nobody is logged in - expected on public
        // pages, and in dev console.error opens the Next.js overlay over the
        // page. Keep the log for real failures only.
        const status = error?.response?.status;
        if (status !== 400 && status !== 401) {
            console.error('Admin fetch failed:', status || error.message);
        }
        throw error;
    }
}

const useAdmin = ()=>{
    const {
        data:admin,
        isLoading,
        isError,
        error,
        refetch
    } = useQuery({
        queryKey: [ "admin"],
        queryFn: fetchAdmin,
        staleTime: 1000 * 60 * 30, 
        gcTime: 1000 * 60 * 60, 
        refetchInterval: false, 
        refetchOnWindowFocus: false, 
        refetchOnMount: false, 
        refetchOnReconnect: false, 
        retry: false, 
        retryDelay: 1000, 
        enabled: !isLoggingOut, 

        placeholderData: null,
    })

    return { admin , isLoading ,isError,error,refetch};
}

export default useAdmin;