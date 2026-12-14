import { QueryClient, DefaultOptions } from '@tanstack/react-query';
import { mayRetryQuery } from '@packages/utils/http/retry-policy';

// request priority mapping for intelligent caching
const CACHE_STRATEGIES = {
  critical: {
    staleTime: 1000 * 60 * 2, 
    gcTime: 1000 * 60 * 10, 
    retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 3),
    retryDelay: (attemptIndex: number) => Math.min(1000 * 2 ** attemptIndex, 30000),
  },
  high: {
    staleTime: 1000 * 60 * 5, 
    gcTime: 1000 * 60 * 15, 
    retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 2),
    retryDelay: (attemptIndex: number) => Math.min(1000 * 2 ** attemptIndex, 20000),
  },
  medium: {
    staleTime: 1000 * 60 * 10, 
    gcTime: 1000 * 60 * 30, 
    retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 1),
    retryDelay: (attemptIndex: number) => Math.min(1000 * 2 ** attemptIndex, 15000),
  },
  low: {
    staleTime: 1000 * 60 * 30, 
    gcTime: 1000 * 60 * 60, 
    retry: 0,
    retryDelay: () => 10000,
  }
};



const defaultOptions: DefaultOptions = {
  queries: {
    staleTime: 1000 * 60 * 5, 
    gcTime: 1000 * 60 * 30, 
    
    refetchOnWindowFocus: false, 
    refetchOnReconnect: 'always',
    refetchOnMount: true,
    
    retry: (failureCount, error: any) => {
      const status = error?.response?.status;

      // A 4xx is not repeated, and a 429 is the 4xx that says why - mayRetryQuery refuses
      // it for every query client in the tree, so this cannot drift from the interceptor.
      if (status >= 400 && status < 500) return false;

      return mayRetryQuery(failureCount, error, status >= 500 ? 3 : 2);
    },
    
    retryDelay: (attemptIndex) => {
      const baseDelay = 1000;
      const maxDelay = 30000;
      const jitter = Math.random() * 0.3;
      return Math.min(baseDelay * Math.pow(2, attemptIndex) * (1 + jitter), maxDelay);
    },
    
    networkMode: 'online',
  },
  
  // A write is never repeated after a 5xx or a dropped connection. The retry that used to
  // live here counted `failureCount` and never looked at what had happened, so one click on
  // Save issued three identical PUTs when the server answered 5xx - and the toast then told
  // the person "nothing was confirmed, so check before sending it again" about a request the
  // app had already repeated twice.
  //
  // Neither half of the old predicate can be kept honestly. A response proves the server saw
  // the request, so a 5xx must not be repeated; and no response does not prove the request
  // never left, because a reset after send looks exactly like a refusal before it. A retry is
  // only safe where the request provably never left the machine, and that is not something
  // this layer can tell - so a write is not retried here, and the person is told to check.
  // Reads keep their retry: repeating one costs nothing.
  //
  // Two replays elsewhere are safe by that same principle and are not this setting:
  // `withCsrfRetry` re-sends the same write when the server answers with a CSRF failure
  // (`packages/libs/auth/csrf-client.ts:79-89`), and the 401 path replays the original request
  // after a token refresh. Both refusals name the token, so the server did not act.
  mutations: {
    retry: false,
    networkMode: 'online',
  },
};

// create optimized query client
export const createOptimizedQueryClient = () => {
  return new QueryClient({
    defaultOptions,
    
    queryCache: undefined, 
    mutationCache: undefined, 
  });
};


export const getCacheStrategy = (priority: keyof typeof CACHE_STRATEGIES = 'medium') => {
  return CACHE_STRATEGIES[priority];
};


export const createQueryOptions = (
  queryKey: string[],
  queryFn: () => Promise<any>,
  options: {
    priority?: keyof typeof CACHE_STRATEGIES;
    enabled?: boolean;
    refetchInterval?: number;
    select?: (data: any) => any;
  } = {}
) => {
  const { priority = 'medium', ...restOptions } = options;
  const strategy = getCacheStrategy(priority);
  
  return {
    queryKey,
    queryFn,
    ...strategy,
    ...restOptions,
  };
};


export const queryClient = createOptimizedQueryClient();
