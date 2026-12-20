"use client";

import React, { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { toast } from "react-hot-toast";
import { Button, Input, Modal, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";



import HelpModal, { HelpSection } from "../../shared/components/HelpModal";
import HelpButton from "../../shared/components/HelpButton";
import { formatDay } from "@packages/utils/date";
import { readStateOf, readStateHasAnswer } from "@packages/utils/query-read-state";


interface Seller {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  isBlocked?: boolean;
}

interface EditSellerData {
  name: string;
  email: string;
}

const SellersPage = () => {
  const [showHelpModal, setShowHelpModal] = useState(false);

  const helpSections: HelpSection[] = [
    {
      title: "Overview",
      content: "This page lists all seller accounts. You can search them, edit a seller's name and email, block or unblock a seller, and delete a seller. It does not handle withdrawals or payouts.",
      subsections: [
        {
          title: "Seller list",
          content: "Each row shows the seller, their status (active or blocked) and when the account was created"
        },
        {
          title: "Search",
          content: "Filter the list by seller name or email"
        }
      ]
    },
    {
      title: "Actions",
      content: "What you can do with a seller:",
      subsections: [
        {
          title: "Edit",
          content: "Change the seller's name and email. The email must be valid and not used by another account"
        },
        {
          title: "Block/Unblock",
          content: "A blocked seller cannot use their account. Their data is kept and you can unblock them at any time"
        },
        {
          title: "Delete",
          content: "Hides the seller, their shop and their products (soft delete). Nothing is erased, and the seller can be restored later"
        }
      ]
    },
    {
      title: "Good to know",
      content: "Failed actions show a message with the reason. If a change does not appear, refresh the page.",
      subsections: []
    }
  ];

  const [searchTerm, setSearchTerm] = useState("");
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [selectedSeller, setSelectedSeller] = useState<Seller | null>(null);
  const [editFormData, setEditFormData] = useState<EditSellerData>({
    name: "",
    email: "",
  });

  const queryClient = useQueryClient();

  // The endpoint pages at 20 a request, and it already sends meta.totalSellers.
  // The header used to count the rows it had instead, so an admin with 300
  // sellers read "20 sellers".
  const {
    data,
    isLoading,
    isPending,
    isError,
    fetchStatus,
    refetch,
    error,
  } = useQuery<{ sellers: Seller[]; totalSellers: number | null }>({
    queryKey: ["sellers"],
    queryFn: async () => {
      const response = await axios.get(
        `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/get-all-sellers`,
        { withCredentials: true }
      );
      return {
        sellers: response.data.data || [],
        totalSellers:
          typeof response.data?.meta?.totalSellers === "number"
            ? response.data.meta.totalSellers
            : null,
      };
    },
    staleTime: 5 * 60 * 1000,
  });
  const sellers = data?.sellers ?? [];
  // What the read has answered, asked once. `isLoading` is `isPending && isFetching`, so a paused
  // read is not loading and not errored: the empty arm below printed "No sellers found" about a
  // list nobody had read, which an admin reads as a fact about the shop's sellers.
  const readState = readStateOf(
    { isPending, isLoading, isError, fetchStatus, data },
    (payload: any) => !(payload?.sellers?.length),
  );
  const totalSellers = data?.totalSellers ?? null;
  const blockSellerMutation = useMutation({
    mutationFn: async ({
      sellerId,
      isBlocked,
    }: {
      sellerId: string;
      isBlocked: boolean;
    }) => {
      const response = await axiosInstance.post(
        `/admin/api/sellers/${sellerId}/block`,
        { isBlocked },
        { withCredentials: true }
      );
      return response.data;
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["sellers"] });
      toast.success(data?.message || "Seller updated");
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Could not update the seller");
    },
  });
  const deleteSellerMutation = useMutation({
    mutationFn: async (sellerId: string) => {
      const response = await axiosInstance.delete(
        `/admin/api/sellers/${sellerId}`,
        { withCredentials: true }
      );
      return response.data;
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["sellers"] });
      toast.success(data?.message || "Seller deleted");
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Could not delete the seller");
    },
  });

  const updateSellerMutation = useMutation({
    mutationFn: async ({
      sellerId,
      data,
    }: {
      sellerId: string;
      data: EditSellerData;
    }) => {
      const response = await axiosInstance.put(
        `/admin/api/sellers/${sellerId}`,
        data,
        { withCredentials: true }
      );
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["sellers"] });
      setIsEditModalOpen(false);
      setSelectedSeller(null);
      toast.success("Seller saved");
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Could not save the seller");
    },
  });

  const handleEditSeller = (seller: Seller) => {
    setSelectedSeller(seller);
    setEditFormData({
      name: seller.name,
      email: seller.email,
    });
    setIsEditModalOpen(true);
  };

  const handleSaveSeller = () => {
    if (selectedSeller) {
      updateSellerMutation.mutate({
        sellerId: selectedSeller.id,
        data: editFormData,
      });
    }
  };

  const handleBlockSeller = (sellerId: string, isBlocked: boolean) => {
    blockSellerMutation.mutate({ sellerId, isBlocked: !isBlocked });
  };

  const handleDeleteSeller = (sellerId: string) => {
    if (
      window.confirm(
        "Delete this seller? The seller, shop and products are hidden (soft delete) and can be restored later."
      )
    ) {
      deleteSellerMutation.mutate(sellerId);
    }
  };

  if (error) {
    return (
      <div className="p-6">
        <div className="bg-red-50 border border-red-200 rounded-lg p-4">
          <h3 className="text-red-800 font-medium">Error loading sellers</h3>
          <p className="text-red-600 text-sm mt-1">
            Please try refreshing the page
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            Sellers Management
          </h1>
          <p className="text-gray-600 mt-1">Manage all sellers</p>
        </div>
        <div className="flex items-center gap-4">
          <div className="text-sm text-gray-500">
            {totalSellers === null
              ? `${sellers.length} shown`
              : `${sellers.length} of ${totalSellers} sellers`}
          </div>
          <HelpButton
            onClick={() => setShowHelpModal(true)}
            text="Sellers Help"
          />
        </div>
      </div>
      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1">
          <Input
            placeholder="Search sellers by name or email..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="pl-10"
          />
        </div>
      </div>
      <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Seller</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {readState === "reading" ? (
              <TableRow>
                <TableCell colSpan={4} className="text-center py-8">
                  <div className="flex items-center justify-center space-x-2">
                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
                    <span>Loading sellers...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : readState === "paused" ? (
              <TableRow>
                <TableCell colSpan={4} className="text-center py-8 text-gray-500">
                  This list has not been read yet. Nothing has gone wrong with it: the request is
                  waiting for a connection, and the sellers will appear on their own when one returns.
                </TableCell>
              </TableRow>
            ) : readState === "failed" ? (
              <TableRow>
                <TableCell colSpan={4} className="text-center py-8 text-red-600" role="alert">
                  Could not load the sellers. This is not an empty list: the request did not answer.{" "}
                  <button type="button" className="underline" onClick={() => void refetch()}>
                    Try again
                  </button>
                </TableCell>
              </TableRow>
            ) : readStateHasAnswer(readState) && sellers.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={4}
                  className="text-center py-8 text-gray-500"
                >
                  No sellers found
                </TableCell>
              </TableRow>
            ) : (
              sellers
                .filter(
                  (seller: Seller) =>
                    seller.name
                      .toLowerCase()
                      .includes(searchTerm.toLowerCase()) ||
                    seller.email
                      .toLowerCase()
                      .includes(searchTerm.toLowerCase())
                )
                .map((seller: Seller) => (
                  <TableRow key={seller.id}>
                    <TableCell>
                      <div>
                        <div className="font-medium text-gray-900">
                          {seller.name}
                        </div>
                        <div className="text-sm text-gray-500">
                          {seller.email}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                          seller.isBlocked
                            ? "bg-red-100 text-red-800"
                            : "bg-green-100 text-green-800"
                        }`}
                      >
                        {seller.isBlocked ? "Blocked" : "Active"}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className="text-sm text-gray-500">
                        {formatDay(seller.createdAt)}
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end space-x-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleEditSeller(seller)}
                          className="text-blue-600 hover:text-blue-800"
                        >
                          Edit
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            handleBlockSeller(
                              seller.id,
                              seller.isBlocked || false
                            )
                          }
                          className={
                            seller.isBlocked
                              ? "text-green-600 hover:text-green-800"
                              : "text-orange-600 hover:text-orange-800"
                          }
                        >
                          {seller.isBlocked ? "Unblock" : "Block"}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleDeleteSeller(seller.id)}
                          className="text-red-600 hover:text-red-800"
                        >
                          Delete
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
            )}
          </TableBody>
        </Table>
      </div>
      <Modal
        isOpen={isEditModalOpen}
        onClose={() => {
          setIsEditModalOpen(false);
          setSelectedSeller(null);
        }}
        title="Edit Seller"
        size="md"
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Name
            </label>
            <Input
              value={editFormData.name}
              onChange={(e) =>
                setEditFormData((prev) => ({ ...prev, name: e.target.value }))
              }
              placeholder="Seller name"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Email
            </label>
            <Input
              type="email"
              value={editFormData.email}
              onChange={(e) =>
                setEditFormData((prev) => ({ ...prev, email: e.target.value }))
              }
              placeholder="Seller email"
            />
          </div>
          <div className="flex justify-end space-x-3 pt-4">
            <Button
              variant="outline"
              onClick={() => {
                setIsEditModalOpen(false);
                setSelectedSeller(null);
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={handleSaveSeller}
              disabled={updateSellerMutation.isPending}
            >
              {updateSellerMutation.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </div>
      </Modal>
      
      {/* Withdraw/Sellers Management Help Modal */}
      <HelpModal
        isOpen={showHelpModal}
        onClose={() => setShowHelpModal(false)}
        title="Sellers Management Guide"
        description="How to view, edit, block and delete seller accounts."
        sections={helpSections}
      />
    </div>
  );
};

export default SellersPage;
