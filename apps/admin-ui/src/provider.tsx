"use client";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import React from "react";
import { createQueryClient } from "./utils/queryConfig";
import { ToastProvider } from "./app/shared/components/providers/ToastProvider";

const Providers = ({ children }: { children: React.ReactNode }) => {
  const [queryClient] = React.useState(() => createQueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        {children}
{/* Mounted only when a build asks for it by name. `next dev` is how the e2e stack serves this app,
    so NODE_ENV alone answered "development" for a run nobody was debugging - and the launcher is a
    fixed button in the bottom-right corner that takes the pointer from whatever is under it. On the
    user UI that was the floating cart button: a browser flow's click was intercepted by the
    devtools' own svg until its 15s timeout, and 41 master heads went red for an overlay. The
    question this asks is "is somebody debugging", not "is this a dev build". */}
        {process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_QUERY_DEVTOOLS === "1" && (
          <ReactQueryDevtools initialIsOpen={false} />
        )}
      </ToastProvider>
    </QueryClientProvider>
  );
};

export default Providers;
