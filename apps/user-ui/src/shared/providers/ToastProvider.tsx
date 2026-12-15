"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Toaster } from "react-hot-toast";
import { LAYER, isDrawerOpen, subscribeDrawerOpen, toastTopInset } from "@packages/utils/layers";

interface ToastProviderProps {
  children: React.ReactNode;
}

export default function ToastProvider({ children }: ToastProviderProps) {
  // Below lg (1023px) the mobile header and the bottom tab bar are on screen (both
  // lg:hidden). A top-right toast covers the header's cart and account icons, so it
  // sits centred below the header there; the bottom is taken by the tab bar.
  const [phone, setPhone] = useState(false);
  // The drawer is a store rather than a prop: the toaster is rendered above the header, and threading
  // a boolean down would make every page depend on the drawer. Server render says closed.
  const drawerOpen = useSyncExternalStore(subscribeDrawerOpen, isDrawerOpen, () => false);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 1023px)");
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return (
    <>
      {children}
      <Toaster
      position={phone ? "top-center" : "top-right"}
      reverseOrder={false}
      gutter={8}
      containerClassName=""
      // 76 below the header on its own, and below the drawer's tab strip when that is open: the toast
      // used to start at 76 in both states, which put 23 of the strip's 38 pixels under it at 390.
      // The sixth site, and the one whose number the library writes for you: react-hot-toast defaults
      // its container to 9999, so a toast sat above the tooltips the ladder puts at the top rung. The
      // inset is geometry and only applies on the phone breakpoint; the layer applies in both.
      containerStyle={{
        ...(phone ? { top: toastTopInset(drawerOpen) } : {}),
        zIndex: LAYER.toast,
      }}
      toastOptions={{
        className: '',
        duration: 4000,
        style: {
          background: '#363636',
          color: '#fff',
          borderRadius: '12px',
          padding: '16px',
          fontSize: '14px',
          fontWeight: '500',
          boxShadow: '0 10px 25px rgba(0, 0, 0, 0.1)',
        },
        success: {
          duration: 3000,
          style: {
            background: '#10B981',
          },
          iconTheme: {
            primary: '#fff',
            secondary: '#10B981',
          },
        },
        error: {
          duration: 5000,
          style: {
            background: '#EF4444',
          },
          iconTheme: {
            primary: '#fff',
            secondary: '#EF4444',
          },
        },
        loading: {
          style: {
            background: '#3B82F6',
          },
          iconTheme: {
            primary: '#fff',
            secondary: '#3B82F6',
          },
        },
      }}
    />
    </>
  );
}
