"use client";
import React from "react";

// Shown when something failed to load for a reason other than being signed out.
const ErrorState = ({
  title = "Something went wrong",
  message = "We could not load this page. Check your connection and try again.",
  onRetry,
}: {
  title?: string;
  message?: string;
  onRetry: () => void;
}) => (
  <div className="min-h-screen flex items-center justify-center p-6" role="alert">
    <div className="max-w-sm text-center">
      <h2 className="text-lg font-semibold mb-2">{title}</h2>
      <p className="text-gray-600 mb-4">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="px-4 py-2 bg-blue-600 text-white rounded"
      >
        Try again
      </button>
    </div>
  </div>
);

export default ErrorState;
