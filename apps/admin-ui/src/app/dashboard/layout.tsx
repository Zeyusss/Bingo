"use client";
import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import SidebarWrapper from "../shared/components/sidebar";
import { QueryProvider } from "../shared/components/providers/QueryProvider";
import useAdmin, { isAdminAuthFailure } from "../../hooks/useAdmin";

const Layout = ({ children }: { children: React.ReactNode }) => {
  const { admin, isLoading, isError, error, refetch } = useAdmin();
  // 400/401 means signed out. Any other error gets a retry, not a redirect.
  const signedOut = isError && isAdminAuthFailure(error);
  const router = useRouter();
  const [isRedirecting, setIsRedirecting] = useState(false);

  useEffect(() => {
    if (!isLoading && signedOut && !admin && !isRedirecting) {
      console.log('Admin authentication failed, redirecting to login...');
      setIsRedirecting(true);
      router.replace('/');
    }
  }, [admin, isLoading, signedOut, router, isRedirecting]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50">
        <div className="flex flex-col items-center space-y-4">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-red-600"></div>
          <p className="text-gray-600">Verifying authentication...</p>
        </div>
      </div>
    );
  }

  if (isRedirecting) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50">
        <div className="flex flex-col items-center space-y-4">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-red-600"></div>
          <p className="text-gray-600">Redirecting to login...</p>
        </div>
      </div>
    );
  }

  if (!admin && !isLoading && isError && !signedOut) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50" role="alert">
        <div className="max-w-sm text-center space-y-3">
          <h2 className="text-lg font-semibold text-gray-900">Something went wrong</h2>
          <p className="text-gray-600">We could not check your session. Check your connection and try again.</p>
          <button
            type="button"
            onClick={() => refetch()}
            className="px-4 py-2 bg-red-600 text-white rounded"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!admin && !isLoading) {
    return null;
  }

 
  return (
    <QueryProvider>
      <div
        className="flex h-full min-h-screen"
        style={{ background: "var(--background)" }}
      >
        <aside
          className="w-[280px] min-w-[250px] max-w-[300px]"
          style={{
            borderRight: "1px solid var(--border)",
            background: "var(--background)",
            padding: "var(--sidebar-padding)",
            boxShadow: "2px 0 8px 0 rgba(175,18,57,0.04)",
            zIndex: 10,
          }}
        >
          <div className="sticky top-0">
            <SidebarWrapper />
          </div>
        </aside>
        {/* min-w-0: a flex child defaults to min-width: auto, so it grows to fit
            the widest table inside it and the whole document scrolls sideways.
            With this, a wide table scrolls inside its own card and the page
            stays the width of the viewport. */}
        <main className="flex-1 min-w-0">
          <div
            className="overflow-auto"
            style={{
              padding: "var(--content-padding)",
              background: "rgba(175,18,57,0.02)",
              minHeight: "100vh",
              borderRadius: "1.25rem 0 0 1.25rem",
            }}
          >
            {children}
          </div>
        </main>
      </div>
    </QueryProvider>
  );
};

export default Layout;
