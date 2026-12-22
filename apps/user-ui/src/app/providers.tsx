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

{/* Mounted only when a build asks for it by name. `next dev` is how the e2e stack serves this app,
    so NODE_ENV alone answered "development" for a run nobody was debugging - and the launcher is a
    fixed button in the bottom-right corner that takes the pointer from whatever is under it. On the
    user UI that was the floating cart button: a browser flow's click was intercepted by the
    devtools' own svg until its 15s timeout, and 41 master heads went red for an overlay. The
    question this asks is "is somebody debugging", not "is this a dev build". */}
        {process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_QUERY_DEVTOOLS === "1" && (
          <ReactQueryDevtools initialIsOpen={false} />
        )}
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
