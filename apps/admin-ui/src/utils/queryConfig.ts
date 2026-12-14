import { QueryClient, DefaultOptions } from '@tanstack/react-query';
import { mayRetryQuery } from '@packages/utils/http/retry-policy';

export interface QueryOptions {
  staleTime?: number;
  gcTime?: number;
  refetchOnWindowFocus?: boolean;
  refetchOnMount?: boolean;
  refetchOnReconnect?: boolean | 'always';
  retry?: boolean | number | ((failureCount: number, error: any) => boolean);
  retryDelay?: number | ((retryAttempt: number, error: any) => number);
  refetchInterval?: number;
}


export const queryConfigs = {
  critical: {
    staleTime: 1000 * 60 * 10, 
    gcTime: 1000 * 60 * 20, 
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retry: (failureCount: number, error: any) => {
      if (error?.response?.status === 401 || error?.response?.status === 403) {
        return false;
      }
      return mayRetryQuery(failureCount, error, 2);
    },
    retryDelay: (attemptIndex: number) => Math.min(1000 * 2 ** attemptIndex, 30000),
  } as QueryOptions,

  dashboard: {
    staleTime: 1000 * 60 * 5, 
    gcTime: 1000 * 60 * 15,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 1),
    retryDelay: 2000,
    refetchInterval: 1000 * 60 * 10, 
  } as QueryOptions,


  standard: {
    staleTime: 1000 * 60 * 8, 
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 1),
    retryDelay: 1500,
  } as QueryOptions,


  analytics: {
    staleTime: 1000 * 60 * 30, 
    gcTime: 1000 * 60 * 60, 
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retry: false,
  } as QueryOptions,


  realtime: {
    staleTime: 1000 * 30, 
    gcTime: 1000 * 60 * 5, 
    refetchOnWindowFocus: true,
    refetchOnMount: true,
    refetchOnReconnect: 'always',
    retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 2),
    retryDelay: 500,
    refetchInterval: 1000 * 60 * 2,
  } as QueryOptions,
};


const defaultOptions: DefaultOptions = {
  queries: {
    
    ...queryConfigs.dashboard,
    
    
    networkMode: 'online',
    
    
    throwOnError: false,
    
    
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    
    
    retry: (failureCount: number, error: any) => {
      const status = error?.response?.status;

      if (status >= 400 && status < 500) return false;

      return mayRetryQuery(failureCount, error, 3);
    },
    
    
    retryDelay: (attemptIndex: number, error: any) => {
      
      if (error?.response?.status === 429) {
        const retryAfter = error.response.headers['retry-after'];
        if (retryAfter) {
          return parseInt(retryAfter) * 1000;
        }
      }
      
      
      const baseDelay = 1000;
      const exponentialDelay = baseDelay * Math.pow(2, attemptIndex);
      const maxDelay = 30000; 
      
      
      const jitter = Math.random() * 0.1 * exponentialDelay;
      
      return Math.min(exponentialDelay + jitter, maxDelay);
    },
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


export const createQueryClient = () => {
  return new QueryClient({
    defaultOptions,
    
  });
};


export const getQueryConfig = (priority: keyof typeof queryConfigs = 'dashboard'): QueryOptions => {
  return queryConfigs[priority];
};


export const createQueryKey = (entity: string, ...params: (string | number | undefined)[]): string[] => {
  const filteredParams = params.filter(param => param !== undefined);
  return [entity, ...filteredParams.map(String)];
};


export const getInfiniteQueryConfig = (priority: keyof typeof queryConfigs = 'standard') => {
  const baseConfig = getQueryConfig(priority);
  return {
    ...baseConfig,
    getNextPageParam: (lastPage: any, pages: any[]) => {
      if (lastPage?.hasMore || lastPage?.nextPage) {
        return lastPage.nextPage || pages.length + 1;
      }
      return undefined;
    },
    getPreviousPageParam: (firstPage: any, pages: any[]) => {
      return pages.length > 1 ? pages.length - 1 : undefined;
    },
  };
};


export const dashboardQueries = {
  metrics: () => createQueryKey('dashboard', 'metrics'),
  revenue: (period?: string) => createQueryKey('dashboard', 'revenue', period),
  users: () => createQueryKey('dashboard', 'users'),
  orders: (status?: string) => createQueryKey('dashboard', 'orders', status),

  liveStats: () => createQueryKey('dashboard', 'live-stats'),
  notifications: () => createQueryKey('dashboard', 'notifications'),
  
  analytics: (type: string, period?: string) => createQueryKey('analytics', type, period),
  reports: (type: string) => createQueryKey('reports', type),
};
