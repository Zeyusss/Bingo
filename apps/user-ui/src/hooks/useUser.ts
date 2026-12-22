import React from "react";
import { useQuery } from "@tanstack/react-query";
import axiosInstance from "../utils/axiosInstance";
import { useAuthStore } from "../store/authStore";
import { isProtected } from "../utils/protected";

const fetchUser = async ({ signal }: { signal?: AbortSignal } = {}) => {
  try {
    const response = await axiosInstance.get("/api/logged-in-user", {
      ...isProtected,
      signal
    });
    
    return response.data.user ?? null;
  } catch (error: any) {
    // A cancelled request is not an answer about who the buyer is. Rethrown so this hook does not
    // answer `null` - which reads as "signed out" to every surface below it - for a request nobody
    // answered. What preserves react-query's cancellation semantics is query-core's own
    // `CancelledError`, which it records before this rejection is read; the rethrow is here so the
    // hook stays honest, not so the library is given a job it does not already do.
    if (error.name === 'AbortError' || error.name === 'CanceledError') {
      throw error;
    }

    if (error.code === 'ECONNREFUSED' || error.code === 'NETWORK_ERROR') {
      console.warn("Backend connection failed - running in offline mode");
      return null;
    }

    // 401 is the only status that answers the question this request asks: it means the server says
    // this buyer is not signed in. Every other failure is a request that did not work - a 400 means
    // it was malformed, which is our bug - and none of them is evidence about who is signed in.
    //
    // Returning `null` for those made a malformed session read indistinguishable from a signed-out
    // buyer. Every surface keyed on the user then read as signed out, and the store was told so:
    // one wrong request signed a buyer out of the whole UI. The throw is what gives that case its
    // own path - react-query records an error, the user is unknown rather than absent, and the
    // session the store already holds is left alone.
    if (error?.response?.status === 401) {
      return null;
    }

    console.error("Failed to fetch user data:", error);
    throw error;
  }
};

const useUser = () => {
  const { isLoggedIn, setLoggedIn } = useAuthStore();
  const [hasInitialized, setHasInitialized] = React.useState(false);

  const {
    data: user,
    isPending,
    isError,
  } = useQuery({
    queryKey: ["user"],
    queryFn: ({ signal }) => fetchUser({ signal }),
    staleTime: 1000 * 60 * 5, 
    gcTime: 1000 * 60 * 30, 
    retry: 1,
    retryDelay: 1000, 
    refetchOnWindowFocus: false,
    refetchOnMount: true, 
    refetchOnReconnect: true,
    enabled: true
  });

  React.useEffect(() => {
    if (hasInitialized) return;

    // The read failed for a reason that is not an answer about this buyer. Stop the loading state
    // so the page is usable, and leave the session exactly as the store has it: setting it false
    // here is what turned a failed read into a logout.
    if (isError) {
      setHasInitialized(true);
      return;
    }

    if (user !== undefined) {
      setHasInitialized(true);
      setLoggedIn(Boolean(user));
    }
  }, [user, isError, hasInitialized, setLoggedIn]);

 
  const shouldShowUser = isLoggedIn || !hasInitialized;
  
  return { 
    user: shouldShowUser ? (user as any) : null, 
    isLoading: !hasInitialized || isPending, 
    isError 
  };
};

export default useUser;
