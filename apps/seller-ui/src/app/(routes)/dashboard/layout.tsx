"use client";
import SidebarBarWrapper from "apps/seller-ui/src/shared/components/sidebar/sidebar";
import { SellerNavDrawer } from "apps/seller-ui/src/shared/components/sidebar/SellerNavDrawer";
import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import useSeller from "../../../hooks/useSeller";
import { Shield, AlertTriangle } from "lucide-react";
import { SessionRecoveryBanner } from "../../../shared/components/ui/SessionRecoveryBanner";

const Layout = ({ children }: { children: React.ReactNode }) => {
  const { seller, isLoading, isError } = useSeller();
  const router = useRouter();

  useEffect(() => {
    if (!seller && !isLoading && !isError) {
      router.push("/login");
    }
  }, [seller, isLoading, isError, router]);

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-blue-500"></div>
      </div>
    );
  }

  // Show verification required message for unverified sellers
  if (
    seller &&
    (!seller.isVerified ||
      seller.verificationStatus === "None" ||
      seller.verificationStatus === "Pending" ||
      seller.verificationStatus === "Rejected" ||
      seller.verificationStatus === "RequiresResubmission")
  ) {
    const getVerificationMessage = () => {
      switch (seller.verificationStatus) {
        case "None":
          return "You need to complete identity verification before accessing the seller dashboard.";
        case "Pending":
          return "Your verification is under review. You'll be notified once it's completed.";
        case "Rejected":
          return "Your verification was rejected. Please review the feedback and try again.";
        case "RequiresResubmission":
          return "Your verification requires resubmission. Please update your documents.";
        default:
          return "You need to complete identity verification before accessing the seller dashboard.";
      }
    };

    const getButtonText = () => {
      switch (seller.verificationStatus) {
        case "None":
          return "Start Verification";
        case "Pending":
          return "View Status";
        case "Rejected":
        case "RequiresResubmission":
          return "Update Verification";
        default:
          return "Start Verification";
      }
    };
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-gray-800 rounded-lg p-8 text-center border border-gray-700">
          <div className="mb-6">
            <div className="mx-auto w-16 h-16 bg-yellow-600 rounded-full flex items-center justify-center mb-4">
              <AlertTriangle size={32} className="text-white" />
            </div>
            <h2 className="text-2xl font-bold text-white mb-2">
              Verification Required
            </h2>
            <p className="text-gray-300">{getVerificationMessage()}</p>
          </div>

          <div className="space-y-3">
            <button
              onClick={() => router.push("/settings/verification")}
              className="w-full bg-yellow-600 hover:bg-yellow-700 text-white px-6 py-3 rounded-lg font-medium transition flex items-center justify-center gap-2"
            >
              <Shield size={20} />
              {getButtonText()}
            </button>

            <button
              onClick={() => router.push("/")}
              className="w-full bg-gray-600 hover:bg-gray-700 text-white px-6 py-2 rounded-lg transition"
            >
              Back to Profile
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-screen"
      style={{ background: "var(--background)" }}
    >
      {/* The navigation. Below 768 it is a drawer rather than 280px taken out of the phone:
          all fifteen pages it links to are desktop compositions, so the drawer is the whole
          fix. The drawer owns the toggle, the focus trap and the focus it gives back; the menu
          itself is unchanged. */}
      <SellerNavDrawer>
        <div className="sticky top-0">
          <SidebarBarWrapper />
        </div>
      </SellerNavDrawer>
      {/* min-w-0, not just flex-1: a flex child defaults to min-width:auto, so
          the main column refused to shrink below the widest thing in it (a
          table) and the whole page - sidebar included - scrolled sideways at
          1024. With min-w-0 the column fits the viewport and a wide table
          scrolls inside its own container instead. */}
      <main className="flex-1 min-w-0">
        <div
          // The scrollport, named: a sticky child resolves against its nearest scrolling
          // ancestor, and this div was `overflow-auto` with the height of its content, so its
          // scrollTop never moved while the window scrolled and a `sticky bottom-0` row behaved
          // as static - measured on the withdrawals page: the Save row at top 1303 of an 844
          // viewport, and still 53px past the fold after scrolling the last field into view.
          // With the height pinned to the screen it scrolls, and the row pins to its bottom.
          //
          // One viewport unit, deliberately. This style object carried `minHeight: "100vh"`
          // from when the div's height was auto, where it only meant "at least a screen". Once
          // the height is pinned, a min-height in a different unit becomes the constraint: vh is
          // the large viewport and dvh the visible one, so on a phone with its chrome showing
          // 100vh is the taller number, min-height wins, the scrollport's bottom sits below the
          // visible bottom, and a `sticky bottom-0` row pins off screen by exactly the chrome
          // height. The floor is gone rather than restated, because `height: 100dvh` above is
          // already the whole statement and a second one in a second unit is how it broke.
          data-scroll-container=""
          className="overflow-y-auto overflow-x-hidden"
          style={{
            height: "100dvh",
            padding: "var(--content-padding)",
            background: "rgba(175,18,57,0.02)",
            borderRadius: "1.25rem 0 0 1.25rem",
          }}
        >
          {/* The drawer's toggle is fixed to the top left below md, so the page reserves its
              height: without this the button sits on the first line of every heading - at 390 it
              covered the "W" of "Withdrawals". */}
          <div className="h-12 md:hidden" aria-hidden="true" />
          {/* Above the page, because it describes the page: every request it
              makes is being refused until the document reloads (row 308). */}
          <SessionRecoveryBanner />
          {children}
        </div>
      </main>
    </div>
  );
};

export default Layout;
