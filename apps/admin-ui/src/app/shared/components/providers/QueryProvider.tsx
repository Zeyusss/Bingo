'use client';

import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mayRetryQuery } from '@packages/utils/http/retry-policy';


// Named and exported so the query-retry case can ask this client's own retry what it does
// with a 429. It is the one client in the tree created inline in a component, which is how
// it stayed out of the config file and out of that case's first list.
export const dashboardQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // The dashboard's three useQuery files go through this client, not the one in
      // queryConfig.ts, so the rule has to be here too: a refused query is not repeated.
      retry: (failureCount: number, error: any) => mayRetryQuery(failureCount, error, 2),
      refetchOnWindowFocus: false,
      staleTime: 5 * 60 * 1000, 
    },
  },
});

interface QueryProviderProps {
  children: React.ReactNode;
}

export const QueryProvider: React.FC<QueryProviderProps> = ({ children }) => {
  return (
    <QueryClientProvider client={dashboardQueryClient}>
      {children}
    </QueryClientProvider>
  );
};
