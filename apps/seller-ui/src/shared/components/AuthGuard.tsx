"use client";
import React, { useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import useSeller from "../../hooks/useSeller";
import { WebSocketProvider } from "../../context/web-socket-context";
import ClientRestrictionWrapper from "./ClientRestrictionWrapper";
import ErrorState from "./ErrorState";

const AuthGuard = ({ children }: { children: React.ReactNode }) => {
  const router = useRouter();
  const pathname = usePathname();

  const publicPaths = ["/login", "/signup", "/forgot-password"];
  const isPublicPath = publicPaths.includes(pathname);

  const { seller, isLoading, isError, error, isFetching, refetch } = useSeller({
    enabled: !isPublicPath,
  });

  useEffect(() => {
    // Only a 401 (the hook returns null for it) means signed out. Any other
    // failure keeps the user here with a retry, instead of looking logged out.
    if (!isPublicPath && !isLoading && !seller && !isError) {
      router.replace("/login");
    }
  }, [seller, isLoading, isError, router, pathname, isPublicPath]);

  if (isPublicPath) {
    return <>{children}</>;
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-32 w-32 border-b-2 border-gray-900"></div>
      </div>
    );
  }

  
  if (seller) {
    return (
      <WebSocketProvider seller={seller}>
        <ClientRestrictionWrapper>{children}</ClientRestrictionWrapper>
      </WebSocketProvider>
    );
  }


  if (isError) {
    // Three failures a person can tell apart: the request never reached a
    // server, the server was too slow to answer, or it answered with an error.
    // Telling someone to check their connection when the server is merely slow
    // sends them looking in the wrong place.
    const failure = (error as any) ?? {};
    const timedOut =
      failure.code === "ECONNABORTED" || /timeout/i.test(String(failure.message ?? ""));
    const unreachable = !failure.response && !timedOut;
    return (
      <ErrorState
        title={
          unreachable
            ? "Can't reach the server"
            : timedOut
              ? "The server is taking too long"
              : undefined
        }
        message={
          unreachable
            ? "We could not reach the server. Check your connection and try again."
            : timedOut
              ? "The server did not answer in time. Try again in a moment."
              : undefined
        }
        busy={isFetching}
        onRetry={() => refetch()}
      />
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="animate-spin rounded-full h-32 w-32 border-b-2 border-gray-900"></div>
    </div>
  );
};

export default AuthGuard;
