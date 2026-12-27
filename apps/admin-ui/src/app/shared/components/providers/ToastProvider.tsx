"use client";

import React, { createContext, useContext, useCallback } from "react";
import { toast, Toaster, ToastOptions } from "react-hot-toast";
import { LAYER } from "@packages/utils/layers";
import { setToastFunction } from "../../../../utils/axiosInstance";

interface ToastContextType {
  showToast: (
    message: string,
    type: "success" | "error" | "loading" | "info"
  ) => void;
  showSuccess: (message: string) => void;
  showError: (message: string) => void;
  showLoading: (message: string) => void;
  showInfo: (message: string) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export const useToast = () => {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error("useToast must be used within a ToastProvider");
  }
  return context;
};

interface ToastProviderProps {
  children: React.ReactNode;
}

export const ToastProvider: React.FC<ToastProviderProps> = ({ children }) => {
  // The top-right toast covers page content on a narrow screen, so at tablet
  // width and below (the range where the sidebar collapses) it sits at the
  // bottom centre.
  const [narrow, setNarrow] = React.useState(false);
  React.useEffect(() => {
    const query = window.matchMedia("(max-width: 1023px)");
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const showToast = useCallback(
    (message: string, type: "success" | "error" | "loading" | "info") => {
      const baseOptions: ToastOptions = {
        duration: type === "loading" ? 6000 : 4000,
        // Every toast carries its own position, which wins over the Toaster prop,
        // so the narrow-screen placement has to be set here too.
        position: narrow ? "bottom-center" : "top-right",
        style: {
          background: "#fff",
          color: "#333",
          border: "1px solid #e5e7eb",
          borderRadius: "8px",
          padding: "12px 16px",
          fontSize: "14px",
          fontWeight: "500",
          boxShadow:
            "0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -2px rgba(0, 0, 0, 0.05)",
          maxWidth: "450px",
        },
      };

      switch (type) {
        case "success":
          toast.success(message, {
            ...baseOptions,
            iconTheme: {
              primary: "#10b981",
              secondary: "#fff",
            },
            style: {
              ...baseOptions.style,
              borderLeft: "4px solid #10b981",
            },
          });
          break;
        case "error":
          toast.error(message, {
            ...baseOptions,
            duration: 7000,
            iconTheme: {
              primary: "#ef4444",
              secondary: "#fff",
            },
            style: {
              ...baseOptions.style,
              borderLeft: "4px solid #ef4444",
            },
          });
          break;
        case "loading":
          toast.loading(message, {
            ...baseOptions,
            duration: 10000,
            style: {
              ...baseOptions.style,
              borderLeft: "4px solid #3b82f6",
            },
          });
          break;
        case "info":
          toast(message, {
            ...baseOptions,
            icon: "📊",
            style: {
              ...baseOptions.style,
              borderLeft: "4px solid #3b82f6",
            },
          });
          break;
      }
    },
    [narrow]
  );

  const showSuccess = useCallback(
    (message: string) => showToast(message, "success"),
    [showToast]
  );
  const showError = useCallback(
    (message: string) => showToast(message, "error"),
    [showToast]
  );
  const showLoading = useCallback(
    (message: string) => showToast(message, "loading"),
    [showToast]
  );
  const showInfo = useCallback(
    (message: string) => showToast(message, "info"),
    [showToast]
  );

  React.useEffect(() => {
    setToastFunction(showToast);
  }, [showToast]);

  const contextValue: ToastContextType = {
    showToast,
    showSuccess,
    showError,
    showLoading,
    showInfo,
  };

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <Toaster
        position={narrow ? "bottom-center" : "top-right"}
        reverseOrder={false}
        gutter={8}
        containerClassName=""
        // The library defaults this container to 9999, which put a toast above the ladder's
        // top rung - a failure notice over a tooltip it was meant to sit under. user-ui names
        // the rung the same way; the two other apps were the ones still on the default.
        containerStyle={{
          ...(narrow ? { bottom: 20 } : { top: 20, right: 20 }),
          zIndex: LAYER.toast,
        }}
        toastOptions={{
          className: "",
          duration: 5000,
          style: {
            background: "#fff",
            color: "#333",
            fontSize: "14px",
          },
          success: {
            duration: 4000,
            iconTheme: {
              primary: "#10b981",
              secondary: "#fff",
            },
          },
          error: {
            duration: 7000,
            iconTheme: {
              primary: "#ef4444",
              secondary: "#fff",
            },
          },
          loading: {
            duration: 10000,
          },
        }}
      />
    </ToastContext.Provider>
  );
};
