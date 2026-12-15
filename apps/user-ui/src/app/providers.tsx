"use client";

import React from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { createOptimizedQueryClient } from "../utils/queryConfig";
import Providers from "../shared/providers/ToastProvider";

import ClientRestrictionWrapper from "../shared/components/ClientRestrictionWrapper";
import ComparisonTray from "../shared/components/comparison/ComparisonTray";
import ComparisonNotifications from "../shared/components/comparison/ComparisonNotifications";
import useUser from "../hooks/useUser";
import { WebSocketProvider } from "../context/web-socket-context";

const AppProviders = ({ children }: { children: React.ReactNode }) => {
  const [queryClient] = React.useState(() => createOptimizedQueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <Providers>
        <ClientRestrictionWrapper>
          <ProvidersWithWebSocket>{children}</ProvidersWithWebSocket>
        </ClientRestrictionWrapper>
        <ComparisonTray />
        <ComparisonNotifications />

        {process.env.NODE_ENV === "development" && <ReactQueryDevtools initialIsOpen={false} />}
      </Providers>
    </QueryClientProvider>
  );
};

export const ProvidersWithWebSocket = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const { user } = useUser();

  // The provider is rendered on every render, with or without a session. It used to
  // switch from a bare fragment to <WebSocketProvider> once the session resolved,
  // which changes the element type at the root of `children`: React unmounted the
  // whole subtree and mounted a new one, so every page's mount effects ran twice and
  // a plain useEffect read that the header issues for its popular searches went out
  // twice on a real page. Nothing is traded for that: the provider's own effect
  // returns early while there is no user, so no socket is built before a session
  // exists.
  return <WebSocketProvider user={user}>{children}</WebSocketProvider>;
};

export default AppProviders;
