"use client";
import React from "react";

export default function Error({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="flex items-center justify-center min-h-screen bg-gray-50 p-6" role="alert">
      <div className="max-w-sm text-center space-y-3">
        <h2 className="text-lg font-semibold text-gray-900">Something went wrong</h2>
        <p className="text-gray-600">This page failed to load. Try again.</p>
        <button type="button" onClick={reset} className="px-4 py-2 bg-blue-600 text-white rounded">
          Try again
        </button>
      </div>
    </div>
  );
}
