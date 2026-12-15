"use client";
import React from "react";
import { usePathname } from "next/navigation";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { createQueryClient } from "../utils/queryConfig";
import { ToastProvider } from "../shared/components/providers/ToastProvider";
import useSeller from "../hooks/useSeller";
import { WebSocketProvider } from "../context/web-socket-context";
import ReauthPrompt from "../shared/components/ReauthPrompt";

const Providers = ({ children }: { children: React.ReactNode }) => {
  const [queryClient] = React.useState(() => createQueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <ProvidersWithWebSocket>
        {children}
        </ProvidersWithWebSocket>
        {/* One prompt for every money route: it renders nothing until a write is refused
            for want of a recent password, and the interceptor that opens it replays the
            request afterwards. */}
        <ReauthPrompt />
        {process.env.NODE_ENV === "development" && <ReactQueryDevtools initialIsOpen={false} />}
      </ToastProvider>
    </QueryClientProvider>
  );
};

// The sign-in routes have no session to ask about: AuthGuard already skips the
// probe there and renders the page. The only thing a probe from this level did on
// those routes was ask "who is the seller" with whatever session another app left
// in the shared cookie jar, which has one honest answer - not you - and costs a
// request to get it. Since a role denial is now a 403 rather than a 401, that
// request also stopped looking like a signed-out visitor to the UI run.
const PUBLIC_ROUTES = ["/login", "/signup", "/forgot-password"];

export const ProvidersWithWebSocket = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const pathname = usePathname();
  // "/login/" is the same page as "/login"; without this the trailing slash slips
  // past the list and the probe comes back on the sign-in screen.
  const route = (pathname ?? "").replace(/\/+$/, "") || "/";
  const { seller } = useSeller({ enabled: !PUBLIC_ROUTES.includes(route) });

  // Rendered on every render, with or without a session: switching between a bare
  // fragment and the provider once the seller resolved changed the element type at
  // the root of `children`, so React unmounted the subtree and mounted a new one and
  // every page's mount effects ran twice. The provider does not build a socket
  // without a seller, so nothing is traded for it.
  return <WebSocketProvider seller={seller}>{children}</WebSocketProvider>;
};


export default Providers;
