"use client";
import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { toast } from "react-hot-toast";
import { toastErrorOnce } from "apps/seller-ui/src/utils/error-toast";
import useSeller from "apps/seller-ui/src/hooks/useSeller";
import { createQueryKey } from "apps/seller-ui/src/utils/queryConfig";
import { LAYER } from "@packages/utils/layers";


interface DeleteShopModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (deletionDate: string) => void;
  isSubmitting: boolean;
}

interface RestoreShopModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  isSubmitting: boolean;
}

const DeleteShopModal: React.FC<DeleteShopModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  isSubmitting,
}) => {
  const [deletionDate, setDeletionDate] = useState("");
  const [confirmText, setConfirmText] = useState("");

  // Cleared when the panel goes away, not when the button is pressed: the fields are what the
  // seller chose, and a refusal has to land back on them.
  useEffect(() => {
    if (!isOpen) {
      setConfirmText("");
      setDeletionDate("");
    }
  }, [isOpen]);

  const handleConfirm = () => {
    // Nothing moves until the server answers. Closing here was the defect: the panel vanished at
    // the click, so on a slow link the seller sat on the base screen with no sign a request was in
    // flight, and the refusal had nowhere to land. The page closes this panel when the request
    // succeeds; a refusal leaves it open, holding the date and the words the seller typed.
    if (isSubmitting) return;
    if (confirmText === "DELETE MY SHOP" && deletionDate) {
      const selectedDate = new Date(deletionDate);
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      if (selectedDate <= today) {
        alert("Please select a future date for deletion.");
        return;
      }

      onConfirm(deletionDate);
    }
  };

  const minDate = new Date();
  minDate.setDate(minDate.getDate() + 1);
  const minDateString = minDate.toISOString().split('T')[0];

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center" style={{ zIndex: LAYER.modal }}>
      <div className="bg-white rounded-lg p-6 w-full max-w-md mx-4">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-gray-900">
            Schedule Shop Deletion
          </h3>
          <button
            onClick={onClose}
            disabled={isSubmitting}
            className="text-gray-400 hover:text-gray-600 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="mb-4">
          <div className="bg-red-50 border border-red-200 rounded-md p-4 mb-4">
            <div className="flex">
              <div className="flex-shrink-0">
                <svg className="h-5 w-5 text-red-400" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
                </svg>
              </div>
              <div className="ml-3">
                <h3 className="text-sm font-medium text-red-800">
                  Warning: your shop closes on the date you choose, and can be
                  restored until then
                </h3>
                <div className="mt-2 text-sm text-red-700">
                  <p>
                    Your shop will close on the date you choose and your products
                    will be removed after that. Your order history and account
                    records are kept.
                  </p>
                  <ul className="list-disc list-inside mt-2">
                    <li>Your shop closes and stops appearing to buyers</li>
                    <li>Your products and inventory are removed after that date</li>
                    <li>Your seller account is blocked</li>
                    <li>Your order history, customer records and shop images are kept</li>
                  </ul>
                  {/* The rule the delete route enforces, said before the seller chooses a date
                      rather than as a refusal after it. This page holds no open-order count -
                      useSeller answers the seller record and the screen reads no order query - so
                      the modal cannot say how many open orders this shop has, and it cannot say
                      whether this shop has any.

                      So this is not the route's sentence and must not become it. shop.ts:57 says
                      "This shop still has open orders..." - a fact, because the route has just
                      checked. This line states the rule that will apply if it applies. Two
                      sentences, two jobs: the route's is authoritative when it speaks, because it
                      is the one that knows, and this one only ever says what will happen. */}
                  <p className="mt-2 text-sm text-red-700">
                    A shop with open orders cannot be deleted. If yours still has any, deliver or
                    cancel them before the date you choose.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="mb-4">
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Deletion Date
            </label>
            <input
              type="date"
              value={deletionDate}
              onChange={(e) => setDeletionDate(e.target.value)}
              min={minDateString}
              disabled={isSubmitting}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-red-500 disabled:bg-gray-100"
            />
            <p className="text-xs text-gray-500 mt-1">
              Your shop closes on this date. Its products are removed after that;
              your order history and account records are kept
            </p>
          </div>

          <div className="mb-4">
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Type "DELETE MY SHOP" to confirm
            </label>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="DELETE MY SHOP"
              disabled={isSubmitting}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-red-500 disabled:bg-gray-100"
            />
          </div>
        </div>

        <div className="flex justify-end space-x-3">
          <button
            onClick={onClose}
            disabled={isSubmitting}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-gray-100 border border-gray-300 rounded-md hover:bg-gray-200 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-gray-500 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            onClick={handleConfirm}
            disabled={!deletionDate || confirmText !== "DELETE MY SHOP" || isSubmitting}
            className="px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting ? "Scheduling..." : "Schedule Deletion"}
          </button>
        </div>
      </div>
    </div>
  );
};

const RestoreShopModal: React.FC<RestoreShopModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  isSubmitting,
}) => {
  const [confirmText, setConfirmText] = useState("");

  // Same handshake as the deletion panel: the panel outlives the request, so the answer lands in
  // the place that asked for it rather than on the base screen.
  useEffect(() => {
    if (!isOpen) setConfirmText("");
  }, [isOpen]);

  const handleConfirm = () => {
    if (isSubmitting) return;
    if (confirmText === "RESTORE MY SHOP") {
      onConfirm();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center" style={{ zIndex: LAYER.modal }}>
      <div className="bg-white rounded-lg p-6 max-w-md w-full mx-4">
        <h2 className="text-xl font-bold text-green-900 mb-4">
          Restore Your Shop
        </h2>
        
        <div className="mb-4">
          <p className="text-sm text-green-700 mb-4">
            This will cancel your scheduled shop deletion and restore your shop to full functionality.
          </p>
          
          <div className="bg-green-50 border border-green-200 rounded-md p-3 mb-4">
            <h4 className="font-medium text-green-800 mb-2">What happens when you restore:</h4>
            <ul className="text-sm text-green-700 space-y-1">
              <li>• Your shop will be immediately reactivated</li>
              <li>• All scheduled deletion will be cancelled</li>
              <li>• Your products will remain available to customers</li>
              <li>• You can continue normal shop operations</li>
            </ul>
          </div>
        </div>

        <div className="mb-4">
          <label className="block text-sm font-medium text-gray-700 mb-2">
            Type "RESTORE MY SHOP" to confirm:
          </label>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            disabled={isSubmitting}
            className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-green-500 disabled:bg-gray-100"
            placeholder="RESTORE MY SHOP"
          />
        </div>

        <div className="flex space-x-3">
          <button
            onClick={onClose}
            disabled={isSubmitting}
            className="flex-1 px-4 py-2 text-sm font-medium text-gray-700 bg-gray-100 border border-gray-300 rounded-md hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            onClick={handleConfirm}
            disabled={confirmText !== "RESTORE MY SHOP" || isSubmitting}
            className="flex-1 px-4 py-2 text-sm font-medium text-white bg-green-600 border border-transparent rounded-md hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting ? "Restoring..." : "Restore Shop"}
          </button>
        </div>
      </div>
    </div>
  );
};

const SettingsPage: React.FC = () => {
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isRestoreModalOpen, setIsRestoreModalOpen] = useState(false);
  const { seller } = useSeller();
  const queryClient = useQueryClient();
  // The restore endpoint refuses when nothing is scheduled ("Shop is not
  // scheduled for deletion. Nothing to restore."), so the control stays inert
  // until there is a deletion to cancel instead of walking the seller into that
  // error behind a typed confirmation.
  const deletionScheduled = Boolean(
    (seller as { deletedAt?: string | null } | undefined)?.deletedAt,
  );


  const deleteShopMutation = useMutation({
    mutationFn: async (deletionDate: string) => {
      // Row 299: through the shared instance, whose request interceptor carries the
      // seller's CSRF token. A bare axios call would reach the service with the
      // cookie and no header, and be refused.
      const response = await axiosInstance.delete("/seller/api/delete", {
        data: { deletionDate },
      });
      
      return response.data;
    },
    onSuccess: () => {
      toast.success("Shop deletion scheduled successfully. You can restore it before the deletion date if needed.");
      setIsDeleteModalOpen(false);
      // The panel behind this modal reads the same cached seller the toast is now contradicting: it
      // would keep saying "Available only after you schedule a deletion" over a disabled Restore
      // until a reload, five minutes of staleTime later at best. The gate is the seller's own
      // deletedAt, so the query is what has to move for the control to agree with the message.
      queryClient.invalidateQueries({ queryKey: createQueryKey("seller") });
    },
    onError: (error: any) => {
      toastErrorOnce(error, "Failed to schedule shop deletion");
    },
  });

  const restoreShopMutation = useMutation({
    mutationFn: async () => {
      const response = await axiosInstance.put("/seller/api/restore", {});
      
      return response.data;
    },
    onSuccess: () => {
      toast.success("Shop restored successfully! Your shop is now active again.");
      // The panel closes on the answer, not on the click, for the same reason the deletion panel
      // does: a refusal has to land where the seller is looking.
      setIsRestoreModalOpen(false);
      // The mirror of the delete: without this the cache still says a deletion is scheduled, so the
      // row keeps offering to cancel one and the button stays enabled, which walks the seller back
      // into the 403 the gate exists to stop.
      queryClient.invalidateQueries({ queryKey: createQueryKey("seller") });
    },
    onError: (error: any) => {
      toastErrorOnce(error, "Failed to restore shop");
    },
  });

  const handleDeleteShop = (deletionDate: string) => {
    deleteShopMutation.mutate(deletionDate);
  };

  const handleRestoreShop = () => {
    restoreShopMutation.mutate();
  };

  return (
    <div className="min-h-screen bg-[#F3F1EE] py-8">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="bg-white shadow rounded-lg">
          <div className="px-6 py-4 border-b border-gray-200">
            <h1 className="text-2xl font-bold text-gray-900">Shop Settings</h1>
            <p className="mt-1 text-sm text-gray-600">
              Manage your shop preferences and account settings
            </p>
          </div>

          <div className="p-6">
            {/* Delivery rates: the seller's own delivery table. It lives here because this is the
                page the sidebar's Settings item reaches - a card on /settings was a feature nobody
                following the sidebar could arrive at. */}
            <div className="mb-8">
              <h2 className="text-lg font-medium text-gray-900 mb-4">Delivery</h2>
              <Link
                href="/dashboard/settings/shipping"
                className="flex items-center justify-between bg-gray-50 rounded-lg p-4 hover:bg-gray-100"
              >
                <span>
                  <span className="block text-sm font-medium text-gray-900">Delivery rates</span>
                  <span className="block text-sm text-gray-600">
                    Price delivery with Bingo&apos;s rates, or set your own zones and prices
                  </span>
                </span>
                <span className="text-sm text-blue-600">Open</span>
              </Link>
            </div>

            {/* General Settings Section */}
            <div className="mb-8">
              <h2 className="text-lg font-medium text-gray-900 mb-4">
                General Settings
              </h2>
              <div className="bg-gray-50 rounded-lg p-4">
                <p className="text-sm text-gray-600">
                  General shop settings and preferences will be available here in future updates.
                </p>
              </div>
            </div>

            {/* Danger Zone */}
            <div className="border-t border-gray-200 pt-8">
              <div className="bg-red-50 border border-red-200 rounded-lg p-6">
                <h2 className="text-lg font-medium text-red-900 mb-2">
                  Danger Zone
                </h2>
                <p className="text-sm text-red-700 mb-4">
                  Your shop closes on the date you choose, and you can restore it
                  until then. That date can be up to 28 days away; past it the shop
                  stays closed and cannot be restored from here. Please be certain
                  before proceeding.
                </p>
                
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-medium text-red-900">
                        Delete Shop
                      </h3>
                      <p className="text-sm text-red-600">
                        Close your shop. Order history and records are kept
                      </p>
                    </div>
                    <button
                      onClick={() => setIsDeleteModalOpen(true)}
                      disabled={deleteShopMutation.isPending}
                      className="px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500 disabled:opacity-50"
                    >
                      {deleteShopMutation.isPending ? "Scheduling..." : "Delete Shop"}
                    </button>
                  </div>

                  <div className="flex items-center justify-between border-t border-red-200 pt-4">
                    <div>
                      <h3 className="text-sm font-medium text-green-900">
                        Restore Shop
                      </h3>
                      <p className="text-sm text-green-600">
                        {deletionScheduled
                          ? "Cancel the scheduled deletion and reopen your shop"
                          : "Available only after you schedule a deletion"}
                      </p>
                    </div>
                    <button
                      onClick={() => setIsRestoreModalOpen(true)}
                      disabled={!deletionScheduled || restoreShopMutation.isPending}
                      className="px-4 py-2 text-sm font-medium text-white bg-green-600 border border-transparent rounded-md hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-green-500 disabled:opacity-50"
                    >
                      {restoreShopMutation.isPending ? "Restoring..." : "Restore Shop"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <DeleteShopModal
        isOpen={isDeleteModalOpen}
        onClose={() => setIsDeleteModalOpen(false)}
        onConfirm={handleDeleteShop}
        isSubmitting={deleteShopMutation.isPending}
      />

      <RestoreShopModal
        isOpen={isRestoreModalOpen}
        onClose={() => setIsRestoreModalOpen(false)}
        onConfirm={handleRestoreShop}
        isSubmitting={restoreShopMutation.isPending}
      />
    </div>
  );
};

export default SettingsPage;
