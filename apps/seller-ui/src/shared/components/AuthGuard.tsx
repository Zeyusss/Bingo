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

  const { seller, isLoading, isError, refetch } = useSeller({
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
    return <ErrorState onRetry={() => refetch()} />;
  }

  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="animate-spin rounded-full h-32 w-32 border-b-2 border-gray-900"></div>
    </div>
  );
};

export default AuthGuard;
