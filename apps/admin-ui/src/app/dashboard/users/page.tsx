"use client";

import React, { useEffect, useState, useMemo } from "react";
import { useAdminStepUp, withStepUp } from "../../../utils/adminStepUp";
import { clampPage } from "@packages/utils/list-page";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { Search, Filter, Edit, Trash2, Eye } from "lucide-react";
import { orderReferenceOf } from "@packages/utils/order-number";
import { formatEgp } from "@/utils/format-currency";
import { Button, Input, Modal, Modal as ConfirmModal, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";



import HelpModal, { HelpSection } from "../../shared/components/HelpModal";
import HelpButton from "../../shared/components/HelpButton";


import { toast } from "react-hot-toast";
import { useQuery as useReactQuery } from "@tanstack/react-query";
import { readStateOf, readStateHasAnswer } from "@packages/utils/query-read-state";

import { formatDay, formatMoment } from "@packages/utils/date";

// A row from get-all-sellers carries no `role` field, so "no role" is how a
// seller row reads. This rule was spelled out six times, and the edit path also
// treated the row's phone number as proof of a seller - a field neither list
// selects, so that arm could never fire.
//
// This is an inference about where the row came from, not a fact about the row:
// a seller row has no role only because getAllSellers does not select one. Now
// that this is the one place that decides, adding `role: true` to the sellers
// select - a reasonable thing for a screen to want - would silently re-route
// every action on every seller row to the users endpoints. When the two lists
// merge, tag rows with their source and have this prefer the tag, keeping the
// no-role test as the fallback.
// The values this build's client knows for sellers.verificationStatus. The repair endpoint
// refuses anything else, so this list is the screen's copy of the same closed set.
export const VERIFICATION_STATUS_CHOICES = [
  "None",
  "Pending",
  "Approved",
  "Rejected",
  "RequiresResubmission",
] as const;

export const isSellerRow = (entity: any): boolean =>
  !!entity && (entity.role === "seller" || !entity.role);

// An address is one long word. Break it at the @ first and only fall back to
// a break inside a part when that part alone is wider than the cell, so a
// narrow card does not split "example.test" down the middle.
const wrappableEmail = (email: string) => {
  const at = (email || "").lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return email;
  return (
    <>
      {email.slice(0, at)}
      <wbr />@{email.slice(at + 1)}
    </>
  );
};

const UsersPage = () => {
  // Promoting a seller to admin mints another account that can move money, so the server refuses
  // it without a code entered in the last fifteen minutes. Same prompt as the money screens.
  const stepUp = useAdminStepUp();
  const [showHelpModal, setShowHelpModal] = useState(false);

  const helpSections: HelpSection[] = [
    {
      title: "Overview",
      content:
        "The Users Management page allows you to view, manage, and moderate all platform users including customers, sellers, and administrators. Monitor user activity, manage permissions, and maintain platform security.",
      subsections: [
        {
          title: "User Types",
          content:
            "Admin (platform administrators), Seller (merchants and vendors), User (customers and buyers)",
        },
        {
          title: "Management Actions",
          content:
            "View profiles, edit information, block/unblock users, delete accounts, manage permissions",
        },
        {
          title: "Monitoring",
          content:
            "Track user activity, registration trends, and account status changes",
        },
      ],
    },
    {
      title: "Search & Filtering",
      content: "Efficiently find and organize users:",
      subsections: [
        {
          title: "Search Function",
          content: "Search users by name, email, or ID using the search bar",
        },
        {
          title: "Role Filtering",
          content:
            "Filter by user type: All, Admin, Seller, or User to focus on specific groups",
        },
        {
          title: "Status Filters",
          content:
            "Toggle to show deleted or blocked users for comprehensive management",
        },
      ],
    },
    {
      title: "User Actions",
      content: "Available management operations:",
      subsections: [
        {
          title: "View Details",
          content:
            "Click the eye icon to view complete user profile, activity history, and statistics",
        },
        {
          title: "Edit Information",
          content:
            "Modify user details including name, email, role, and contact information",
        },
        {
          title: "Block/Unblock",
          content:
            "Temporarily restrict user access while preserving account data",
        },
        {
          title: "Delete Account",
          content:
            "Permanently remove user accounts (use with caution - this action cannot be undone)",
        },
      ],
    },
    {
      title: "User Details View",
      content: "Comprehensive user information:",
      subsections: [
        {
          title: "Profile Information",
          content:
            "View personal details, contact information, and account creation date",
        },
        {
          title: "Activity Metrics",
          content:
            "For sellers: view shop sales, unique buyers, product value, and purchase analytics",
        },
        {
          title: "Account Status",
          content:
            "Monitor verification status, account restrictions, and recent activity",
        },
      ],
    },
    {
      title: "Best Practices",
      content: "Effective user management guidelines:",
      subsections: [
        {
          title: "Security",
          content:
            "Regularly review admin permissions, monitor suspicious activity, use blocking before deletion",
        },
        {
          title: "Communication",
          content:
            "Notify users of account changes, provide clear reasons for restrictions",
        },
        {
          title: "Data Protection",
          content:
            "Handle user data responsibly, respect privacy settings, maintain audit trails",
        },
      ],
    },
  ];

  const [page, setPage] = useState(1);
  const limit = 10;
  const [roleFilter, setRoleFilter] = useState<
    "all" | "admin" | "seller" | "user"
  >("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [selectedEntity, setSelectedEntity] = useState<any | null>(null);
  const [editFormData, setEditFormData] = useState<any>({
    name: "",
    email: "",
    role: "user",
  });
  const [showDeleted, setShowDeleted] = useState(false);
  const [showBlocked, setShowBlocked] = useState(false);
  const [confirmAction, setConfirmAction] = useState<null | {
    type: "block" | "delete";
    entity: any;
  }>(null);
  const queryClient = useQueryClient();
  const [viewEntityType, setViewEntityType] = useState<
    "user" | "seller" | null
  >(null);
  const [viewEntityId, setViewEntityId] = useState<string | null>(null);
  const [productPage, setProductPage] = useState(1);
  const productPageSize = 5;

  const { data: viewDetails, isLoading: isViewLoading } = useReactQuery({
    queryKey: ["view-details", viewEntityType, viewEntityId],
    queryFn: async () => {
      if (!viewEntityType || !viewEntityId) return null;
      if (viewEntityType === "user") {
        const res = await axios.get(
          `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/users/${viewEntityId}/details`,
          { withCredentials: true }
        );
        return { type: "user", data: res.data.user };
      } else if (viewEntityType === "seller") {
        const res = await axios.get(
          `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/sellers/${viewEntityId}/details`,
          { withCredentials: true }
        );
        return {
          type: "seller",
          data: res.data.seller,
          // Present only when the typed read refused the row: the panel shows the stored value
          // and offers the repair instead of a status it cannot render.
          verificationStatusUnreadable: res.data.verificationStatusUnreadable ?? null,
          totalShopSales: res.data.totalShopSales,
          uniqueBuyersCount: res.data.uniqueBuyersCount,
          totalProductValue: res.data.totalProductValue,
          totalPurchasesAnalytics: res.data.totalPurchasesAnalytics,
        };
      }
      return null;
    },
    enabled: !!viewEntityType && !!viewEntityId,
  });

  const { data, isLoading, isPending, isError, fetchStatus, refetch } = useQuery<{
    users: any[];
    sellers: any[];
    meta: any;
  }>({
    queryKey: [roleFilter, page, limit, showDeleted],
    queryFn: async () => {
      if (roleFilter === "seller") {
        const res = await axios.get(
          `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/get-all-sellers?page=${page}&limit=${limit}&showDeleted=${showDeleted}`,
          { withCredentials: true }
        );
        return { sellers: res.data.data, users: [], meta: res.data.meta };
      } else if (roleFilter === "all") {
        const [usersRes, sellersRes] = await Promise.all([
          axios.get(
            `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/get-all-users?page=${page}&limit=${limit}&showDeleted=${showDeleted}`,
            { withCredentials: true }
          ),
          axios.get(
            `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/get-all-sellers?page=${page}&limit=${limit}&showDeleted=${showDeleted}`,
            { withCredentials: true }
          ),
        ]);
        return {
          users: usersRes.data.data,
          sellers: sellersRes.data.data,
          meta: {
            totalUsers: usersRes.data.meta.totalUsers,
            totalSellers: sellersRes.data.meta.totalSellers,
          },
        };
      } else {
        const res = await axios.get(
          `${process.env.NEXT_PUBLIC_SERVER_URI}/admin/api/get-all-users?page=${page}&limit=${limit}&showDeleted=${showDeleted}`,
          { withCredentials: true }
        );
        return { users: res.data.data, sellers: [], meta: res.data.meta };
      }
    },
    staleTime: 5 * 60 * 1000,
  });

  const entities =
    roleFilter === "all"
      ? [
          ...(data?.users?.filter((u) => !!u.isDeleted === showDeleted) || []),
          ...(data?.sellers?.filter((s) => !!s.isDeleted === showDeleted) ||
            []),
        ]
      : roleFilter === "seller"
      ? (data?.sellers || []).filter((s) => !!s.isDeleted === showDeleted)
      : (data?.users || []).filter((u) => !!u.isDeleted === showDeleted);

  const meta = data?.meta || {};
  // "all" merges two separately paged lists and returns no totalPages, so this
  // is a no-op there until that is fixed; in the single-role modes it stops the
  // screen sitting past the end after the last user on the last page is deleted.
  useEffect(() => {
    clampPage(page, data?.meta?.totalPages, setPage);
  }, [page, data?.meta?.totalPages]);

  // What the read has answered, asked once. `isLoading` is `isPending && isFetching`, so a paused
  // read is neither loading nor errored: the empty arm below printed "No users found" about a list
  // nobody had read, which reads as a fact about the accounts rather than about the request.
  const readState = readStateOf(
    { isPending, isLoading, isError, fetchStatus, data },
    (payload: any) => !((payload?.users?.length ?? 0) + (payload?.sellers?.length ?? 0)),
  );

  const filteredEntities = useMemo(() => {
    return entities.filter((entity: any) => {
      const matchesSearch =
        entity.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        entity.email.toLowerCase().includes(searchTerm.toLowerCase());
      const matchesRole =
        roleFilter === "all" ||
        (roleFilter === "seller" && isSellerRow(entity)) ||
        (roleFilter === "user" && entity.role === "user") ||
        (roleFilter === "admin" && entity.role === "admin");
      const matchesDeleted = !!entity.isDeleted === showDeleted;
      const matchesBlocked = showBlocked ? entity.isBlocked : true;
      return matchesSearch && matchesRole && matchesDeleted && matchesBlocked;
    });
  }, [entities, searchTerm, roleFilter, showDeleted, showBlocked]);

  // The header count. `filteredEntities` is what this page is showing after the
  // search box, so the total beside it has to come from the same population.
  // It used to print the users total against the merged users+sellers list, and
  // fall back to the page length when the total was missing, which invented a
  // denominator out of ten rows.
  const countLine = (() => {
    const shown = filteredEntities.length;
    const totalUsers =
      typeof meta.totalUsers === "number" ? meta.totalUsers : null;
    const totalSellers =
      typeof meta.totalSellers === "number" ? meta.totalSellers : null;

    if (roleFilter === "all") {
      // With no total there is nothing the row count can honestly qualify, so
      // the header says nothing rather than a number that reads as a population.
      if (totalUsers === null && totalSellers === null) return null;
      return `${shown} of ${(totalUsers ?? 0) + (totalSellers ?? 0)} users and sellers`;
    }
    if (roleFilter === "seller") {
      return totalSellers === null ? null : `${shown} of ${totalSellers} sellers`;
    }
    // User and admin are client-side slices of the users collection, and the
    // server sends no per-role count, so there is no total to put beside them.
    // The words say "on this page" because that is all the number is: filtering
    // to Admin over a page of buyers reads 0, which is the page, not the
    // population.
    return `${shown} shown on this page`;
  })();

  const blockMutation = useMutation({
    mutationFn: async ({
      id,
      isBlocked,
      entity,
    }: {
      id: string;
      isBlocked: boolean;
      entity: any;
    }) => {
      if (isSellerRow(entity)) {
        const response = await axiosInstance.post(
          `/admin/api/sellers/${id}/block`,
          { isBlocked },
          { withCredentials: true }
        );
        return response.data;
      } else {
        const response = await axiosInstance.post(
          `/admin/api/users/${id}/block`,
          { isBlocked },
          { withCredentials: true }
        );
        return response.data;
      }
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({
        queryKey: [roleFilter === "seller" ? "sellers" : "users"],
      });
      toast.success(data?.message || "Status updated");
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to update status");
    },
  });

  // The repair for a verificationStatus this build cannot read. One value on one row; the
  // server refuses if the row moved, so a second admin is told rather than overwriting.
  const repairVerificationMutation = useMutation({
    mutationFn: async ({
      id,
      verificationStatus,
    }: {
      id: string;
      verificationStatus: string;
    }) => {
      const response = await axiosInstance.post(
        `/admin/api/sellers/${id}/verification-status`,
        { verificationStatus },
        { withCredentials: true }
      );
      return response.data;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({
        queryKey: ["view-details", viewEntityType, viewEntityId],
      });
      queryClient.invalidateQueries({
        queryKey: [roleFilter === "seller" ? "sellers" : "users"],
      });
      toast.success(data?.message || "Verification status repaired");
    },
    onError: (error: any) => {
      // A refused repair leaves the panel showing the row it read before, and that row is the
      // thing the refusal is about: the admin is told the stored value could not be read and then
      // looks at a panel still presenting it. The read is the screen's job, so the refusal
      // re-reads rather than asking the reader to close the panel and open the seller again.
      queryClient.invalidateQueries({
        queryKey: ["view-details", viewEntityType, viewEntityId],
      });
      toast.error(
        error?.response?.data?.message || "Failed to repair the verification status"
      );
    },
  });
  // What the admin is about to write. Pending is the safest default: it puts the seller back in
  // the review queue rather than granting or denying anything on a value nobody has read yet.
  const [repairVerificationValue, setRepairVerificationValue] =
    useState<string>("Pending");

  const deleteMutation = useMutation({
    mutationFn: async (entity: any) => {
      if (isSellerRow(entity)) {
        const response = await axiosInstance.delete(
          `/admin/api/sellers/${entity.id}`,
          { withCredentials: true }
        );
        return response.data;
      } else {
        const response = await axiosInstance.delete(
          `/admin/api/users/${entity.id}`,
          { withCredentials: true }
        );
        return response.data;
      }
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({
        queryKey: [roleFilter === "seller" ? "sellers" : "users"],
      });
      toast.success(data?.message || "Deleted");
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to delete");
    },
  });

  const updateMutation = useMutation({
    mutationFn: async ({
      id,
      data,
      prevRole,
      entity,
    }: {
      id: string;
      data: any;
      prevRole?: string;
      entity?: any;
    }) => {
      const isSeller = isSellerRow(entity);
      const isUser = entity && entity.role === "user";
      if (isSeller) {
        if (data.role === "user" && prevRole !== "user") {
          const response = await axiosInstance.post(
            `/admin/api/sellers/${id}/demote-to-user`,
            {},
            { withCredentials: true }
          );
          return response.data;
        } else if (data.role === "admin" && prevRole !== "admin") {
          const response = await withStepUp(stepUp.ensure, () =>
            axiosInstance.post(
              `/admin/api/sellers/${id}/promote-to-admin`,
              {},
              { withCredentials: true }
            )
          );
          return response.data;
        } else {
          const response = await axiosInstance.put(
            `/admin/api/sellers/${id}`,
            data,
            { withCredentials: true }
          );
          return response.data;
        }
      } else if (isUser || entity?.role === "admin") {
        const response = await axiosInstance.put(
          `/admin/api/users/${id}`,
          data,
          { withCredentials: true }
        );
        return response.data;
      } else {
        const response = await axiosInstance.put(
          `/admin/api/users/${id}`,
          data,
          { withCredentials: true }
        );
        return response.data;
      }
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({
        queryKey: [roleFilter === "seller" ? "sellers" : "users"],
      });
      setIsEditModalOpen(false);
      setSelectedEntity(null);
      if (data?.message) toast.success(data.message);
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "An error occurred");
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async (entity: any) => {
      if (isSellerRow(entity)) {
        const response = await axiosInstance.patch(
          `/admin/api/sellers/${entity.id}/restore`,
          {},
          { withCredentials: true }
        );
        return response.data;
      } else {
        const response = await axiosInstance.patch(
          `/admin/api/users/${entity.id}/restore`,
          {},
          { withCredentials: true }
        );
        return response.data;
      }
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({
        queryKey: [roleFilter === "seller" ? "sellers" : "users"],
      });
      toast.success(data?.message || "Restored");
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to restore");
    },
  });

  const handleEditEntity = (entity: any) => {
    setSelectedEntity(entity);
    setEditFormData({
      name: entity.name,
      email: entity.email,
      role: "",
    });
    setIsEditModalOpen(true);
  };

  const handleSaveEntity = () => {
    if (selectedEntity) {
      // The form's one irreversible change is a move to a plain user account,
      // and it can come from either side: a seller row (which carries no role
      // field) or an admin row. The old guard only covered the seller - and even
      // that spelled the row type wrong, so no prompt ever appeared before a
      // demotion. Promote-to-seller is gone: nothing can put "seller" in
      // editFormData.role, so a user row's only change is a reversible one.
      const demotingToUser =
        editFormData.role === "user" &&
        (isSellerRow(selectedEntity) || selectedEntity.role === "admin");
      if (demotingToUser) {
        // What a demoted seller loses, verified: the demote route retires the
        // seller (isDeleted set, shop and products hidden: admin-service
        // controllers/admin/seller-retirement.ts), and isAuthenticated loads the
        // seller row by the token's id and answers 401 "Account has been
        // suspended or deleted." for a deleted one (packages/middleware/
        // isAuthenticated.ts, the isDeleted branch near :215), so the token
        // stops working on the next request, not at expiry. Row 344.
        const from = isSellerRow(selectedEntity) ? "seller" : "admin";
        if (
          !window.confirm(
            `Are you sure you want to demote this ${from} to user? ${
              from === "admin"
                ? "The account loses access to the admin dashboard and every admin action. "
                : "The account loses its seller access. "
            }This action cannot be undone.`
          )
        ) {
          return;
        }
      }
      updateMutation.mutate({
        id: selectedEntity.id,
        data: editFormData,
        prevRole: selectedEntity.role,
        entity: selectedEntity,
      });
    }
  };

  const handleBlockEntity = (id: string, isBlocked: boolean, entity: any) => {
    setConfirmAction({
      type: "block",
      entity: { ...entity, _wasBlocked: isBlocked, isBlocked: !isBlocked },
    });
  };

  const handleDeleteEntity = (entity: any) => {
    setConfirmAction({ type: "delete", entity });
  };

  const getRoleBadgeColor = (role?: string) => {
    if (!role) return "bg-blue-100 text-blue-800";
    switch (role) {
      case "admin":
        return "bg-red-100 text-red-800";
      case "seller":
        return "bg-blue-100 text-blue-800";
      case "user":
        return "bg-green-100 text-green-800";
      default:
        return "bg-gray-100 text-gray-800";
    }
  };

  // No page-level error return here. It used to answer a failed read with "Error loading users /
  // Please try refreshing the page", which is above the table and returns before it renders - so
  // the table's own failed arm, the one that says this is not an empty list and offers a "Try
  // again" that refetches, could never be reached for the failure it was written for. The arm
  // below answers every read state the query reports; a second answer above it only competes.

  return (
    <div className="p-6 space-y-6">

      <div className="bg-white border-b border-gray-200 mb-6 shadow-sm rounded-md">
      <div className="px-6 py-4">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Users Management</h1>
          <p className="text-gray-600 mt-1">
            Manage all users, sellers, and admins
          </p>
        </div>
        <div className="flex items-center gap-4">
          {countLine && (
            <div className="text-sm text-gray-500">{countLine}</div>
          )}
          <HelpButton
            onClick={() => setShowHelpModal(true)}
            text="Users Help"
          />
        </div>
      </div>
      </div>
      </div>


      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1">
          <Search
            className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400"
            size={20}
          />
          <Input
            placeholder="Search users by name or email..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="pl-10"
          />
        </div>
        <div className="flex items-center gap-2">
          <Filter size={20} className="text-gray-400" />
          <select
            aria-label="Filter by role"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as any)}
            className="px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="all">All Roles</option>
            <option value="admin">Admin</option>
            <option value="seller">Seller</option>
            <option value="user">User</option>
          </select>
        </div>
      </div>

      {/* Both boxes narrow the list to one kind of row rather than adding a kind
          to it: deleted accounts are hidden until "Only Deleted" is ticked, and
          blocked accounts are already in the default list (the API does not
          filter them out, and the Status column shows them), so ticking "Only
          Blocked" is how an admin asks "who is blocked?". The labels say "Only"
          because "Show" read as "add these to the list", which is not what
          either box does. */}
      <div className="flex items-center gap-4 mb-2">
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={showDeleted}
            onChange={() => setShowDeleted((v) => !v)}
            id="show-deleted-toggle"
          />
          <label htmlFor="show-deleted-toggle" className="text-sm">
            Only Deleted
          </label>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={showBlocked}
            onChange={() => setShowBlocked((v) => !v)}
            id="show-blocked-toggle"
          />
          <label htmlFor="show-blocked-toggle" className="text-sm">
            Only Blocked
          </label>
        </div>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>User</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="text-right max-[1240px]:pr-1">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {readState === "reading" ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-8">
                  <div className="flex items-center justify-center space-x-2">
                    <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
                    <span>Loading users...</span>
                  </div>
                </TableCell>
              </TableRow>
            ) : readState === "paused" ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-8 text-gray-500">
                  This list has not been read yet. Nothing has gone wrong with it: the request is
                  waiting for a connection, and the users will appear on their own when one returns.
                </TableCell>
              </TableRow>
            ) : readState === "failed" ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-8 text-red-600" role="alert">
                  Could not load the users. This is not an empty list: the request did not answer.{" "}
                  <button type="button" className="underline" onClick={() => void refetch()}>
                    Try again
                  </button>
                </TableCell>
              </TableRow>
            ) : readStateHasAnswer(readState) && filteredEntities.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={5}
                  className="text-center py-8 text-gray-500"
                >
                  No users found
                </TableCell>
              </TableRow>
            ) : (
              filteredEntities.map((entity: any) => {
                return (
                  <TableRow key={entity.id}>
                    {/* The name is the row's header, so a reader who tabs into this row's controls
                        hears which row they are on. A td with no scope leaves Edit, View details and
                        Delete with no subject on any row. The classes are the cell's own box, because
                        TableHead brings a header's: h-12 is cancelled by h-auto, p-4 keeps the cell's
                        padding, and font-normal and text-left beat the bold, centred th default. */}
                    <TableHead
                      scope="row"
                      className="h-auto p-4 align-middle text-left font-normal text-gray-900"
                    >
                      <div>
                        <div className="font-medium text-gray-900 break-words">
                          {entity.name}
                        </div>
                        <div className="text-sm text-gray-500 [overflow-wrap:anywhere]">
                          {wrappableEmail(entity.email)}
                        </div>
                      </div>
                    </TableHead>
                    <TableCell>
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${getRoleBadgeColor(
                          entity.role
                        )}`}
                      >
                        {entity.role
                          ? entity.role.charAt(0).toUpperCase() +
                            entity.role.slice(1)
                          : "Seller"}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                          entity.isDeleted
                            ? "bg-gray-400 text-white"
                            : entity.isBlocked
                            ? "bg-red-100 text-red-800"
                            : "bg-green-100 text-green-800"
                        }`}
                      >
                        {entity.isDeleted
                          ? "Deleted"
                          : entity.isBlocked
                          ? "Blocked"
                          : "Active"}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className="text-sm text-gray-500">
                        {formatDay(entity.createdAt)}
                      </span>
                    </TableCell>
                    <TableCell className="text-right max-[1240px]:pl-1 max-[1240px]:pr-1">
                      {/* The four controls are about 224px wide on one line. Below roughly 1240px the card cannot give them that and still leave the user column room for an address, so the cluster wraps instead of pushing the buttons past the right edge. The wrapped grid is sized to its own buttons - max-content columns packed right, a 4px gap and 4px instead of 16px of cell padding below this width - because equal columns gave the widest label ("Unblock") less room than its text, and it spilled out of the box and over the end of the Created date. Sizing it that way without the padding trim takes the space from the User column instead: 28px, which pushed two of five email addresses onto an extra line. Above 1240px the cluster stays on one line; a long address can still break onto a second line, so those rows can sit taller than they did before this change. */}
                      <div className="flex items-center justify-end gap-2 max-[1240px]:grid max-[1240px]:grid-cols-[max-content_max-content] max-[1240px]:justify-end max-[1240px]:justify-items-end max-[1240px]:gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label="Edit"
                          onClick={() => handleEditEntity(entity)}
                          className="text-blue-600 hover:text-blue-800"
                        >
                          <Edit size={16} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label="View details"
                          onClick={() => {
                            setViewEntityType(
                              isSellerRow(entity) ? "seller" : "user"
                            );
                            setViewEntityId(entity.id);
                            setProductPage(1);
                          }}
                          className="text-gray-600 hover:text-gray-900"
                        >
                          <Eye size={16} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            handleBlockEntity(
                              entity.id,
                              entity.isBlocked || false,
                              entity
                            )
                          }
                          className={
                            entity.isBlocked
                              ? "text-green-600 hover:text-green-800"
                              : "text-orange-600 hover:text-orange-800"
                          }
                        >
                          {entity.isBlocked ? "Unblock" : "Block"}
                        </Button>
                        {/* Hide delete button if already deleted */}
                        {!entity.isDeleted && (
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label="Delete"
                            onClick={() => handleDeleteEntity(entity)}
                            className="text-red-600 hover:text-red-800"
                          >
                            <Trash2 size={16} />
                          </Button>
                        )}
                        {showDeleted && entity.isDeleted && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => restoreMutation.mutate(entity)}
                            className="text-green-600 hover:text-green-800"
                          >
                            Restore
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Only show pagination if there are more items than limit */}
      {(meta.totalUsers > limit || meta.totalSellers > limit || filteredEntities.length > limit) && (
        <div className="flex justify-center items-center gap-2 mt-4">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page === 1}
            className="px-3 py-1 border rounded disabled:opacity-50"
          >
            Previous
          </button>
          <span>
            Page {meta.currentPage || page} of {meta.totalPages || 1}
          </span>
          <button
            onClick={() =>
              setPage((p) =>
                meta.totalPages ? Math.min(meta.totalPages, p + 1) : p + 1
              )
            }
            disabled={meta.totalPages ? page >= meta.totalPages : true}
            className="px-3 py-1 border rounded disabled:opacity-50"
          >
            Next
          </button>
        </div>
      )}

      <Modal
        isOpen={isEditModalOpen}
        onClose={() => {
          setIsEditModalOpen(false);
          setSelectedEntity(null);
        }}
        title="Edit User"
        size="md"
      >
        <div className="space-y-4">
          <div>
            <label
              htmlFor="edit-user-name"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              Name
            </label>
            <Input
              id="edit-user-name"
              value={editFormData.name}
              onChange={(e) =>
                setEditFormData((prev: any) => ({
                  ...prev,
                  name: e.target.value,
                }))
              }
              placeholder="User name"
            />
          </div>
          <div>
            <label
              htmlFor="edit-user-email"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              Email
            </label>
            <Input
              id="edit-user-email"
              type="email"
              value={editFormData.email}
              onChange={(e) =>
                setEditFormData((prev: any) => ({
                  ...prev,
                  email: e.target.value,
                }))
              }
              placeholder="User email"
            />
          </div>
          <div>
            <label
              htmlFor="edit-user-role"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              Role
            </label>
            {/* The label is bound to the control, so what this dropdown sets
                is named for a screen reader as well as for the eye. */}
            <select
              id="edit-user-role"
              value={editFormData.role || ""}
              onChange={(e) =>
                setEditFormData((prev: any) => ({
                  ...prev,
                  role: e.target.value as any,
                }))
              }
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="" disabled>
                Select the role
              </option>
              {/* User: can only promote to admin */}
              {selectedEntity?.role === "user" && (
                <option value="admin">Admin</option>
              )}
              {/* Admin: can only demote to user */}
              {selectedEntity?.role === "admin" && (
                <option value="user">User</option>
              )}
              {/* Seller: can be demoted to user or promoted to admin */}
              {isSellerRow(selectedEntity) && (
                <>
                  <option value="user">User</option>
                  <option value="admin">Admin</option>
                </>
              )}
            </select>
          </div>
          {/* Remove all UI/logic for promoting user to seller (no phone/country fields, no promote-to-seller mutation) */}
          <div className="flex justify-end space-x-3 pt-4">
            <Button
              variant="outline"
              onClick={() => {
                setIsEditModalOpen(false);
                setSelectedEntity(null);
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={handleSaveEntity}
              disabled={updateMutation.isPending}
            >
              {updateMutation.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={!!confirmAction}
        onClose={() => setConfirmAction(null)}
        title={
          confirmAction?.type === "delete"
            ? "Confirm Delete"
            : confirmAction?.entity?._wasBlocked
            ? "Confirm Unblock"
            : "Confirm Block"
        }
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-gray-700">
            {confirmAction?.type === "delete"
              ? `Are you sure you want to delete this ${
                  isSellerRow(confirmAction?.entity) ? "seller" : "user"
                }? This action cannot be undone.`
              : confirmAction?.entity?._wasBlocked
              ? "Are you sure you want to unblock this user/seller?"
              : "Are you sure you want to block this user/seller?"}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirmAction(null)}>
              Cancel
            </Button>
            <Button
              variant={
                confirmAction?.type === "delete" ? "destructive" : "default"
              }
              onClick={() => {
                if (confirmAction?.type === "delete") {
                  deleteMutation.mutate(confirmAction.entity);
                } else if (confirmAction?.type === "block") {
                  blockMutation.mutate({
                    id: confirmAction.entity.id,
                    isBlocked: confirmAction.entity.isBlocked,
                    entity: confirmAction.entity,
                  });
                }
                setConfirmAction(null);
              }}
            >
              Confirm
            </Button>
          </div>
        </div>
      </ConfirmModal>
      <Modal
        isOpen={!!viewEntityType && !!viewEntityId}
        onClose={() => {
          setViewEntityType(null);
          setViewEntityId(null);
        }}
        title={
          viewDetails?.type === "seller"
            ? "Seller Details"
            : viewDetails?.type === "user"
            ? "User Details"
            : "Details"
        }
        size="xl"
      >
        {isViewLoading ? (
          <div className="py-8 text-center text-gray-500">Loading...</div>
        ) : viewDetails?.type === "seller" && viewDetails.data ? (
          ((() => {
            const totalShopSales =
              viewDetails &&
              "totalShopSales" in viewDetails &&
              typeof viewDetails.totalShopSales === "number"
                ? viewDetails.totalShopSales
                : 0;
            const uniqueBuyersCount =
              viewDetails && "uniqueBuyersCount" in viewDetails
                ? viewDetails.uniqueBuyersCount
                : 0;
            const totalProductValue =
              viewDetails &&
              "totalProductValue" in viewDetails &&
              typeof viewDetails.totalProductValue === "number"
                ? viewDetails.totalProductValue
                : 0;
            const totalPurchasesAnalytics =
              viewDetails &&
              "totalPurchasesAnalytics" in viewDetails &&
              typeof viewDetails.totalPurchasesAnalytics === "number"
                ? viewDetails.totalPurchasesAnalytics
                : 0;
            if (!viewDetails || !viewDetails.data) return <></>;
            return (
              <div className="space-y-4 max-h-[70vh] overflow-y-auto">
                <div className="mb-2">
                  <h3 className="font-bold text-lg mb-1">Seller Info</h3>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <b>Name:</b> {viewDetails.data.name}
                    </div>
                    <div>
                      <b>Email:</b> {viewDetails.data.email}
                    </div>
                    <div>
                      <b>Phone:</b> {viewDetails.data.phone_number}
                    </div>
                    <div>
                      <b>Country:</b> {viewDetails.data.country}
                    </div>
                    <div>
                      <b>Created At:</b>{" "}
                      {formatMoment(viewDetails.data.createdAt)}
                    </div>
                    <div>
                      <b>Blocked:</b>{" "}
                      {viewDetails.data.isBlocked ? "Yes" : "No"}
                    </div>
                    <div>
                      <b>Deleted:</b>{" "}
                      {viewDetails.data.isDeleted ? "Yes" : "No"}
                    </div>
                    {viewDetails.data.blockedAt && (
                      <div>
                        <b>Blocked At:</b>{" "}
                        {formatMoment(viewDetails.data.blockedAt)}
                      </div>
                    )}
                    {viewDetails.data.deletedAt && (
                      <div>
                        <b>Deleted At:</b>{" "}
                        {formatMoment(viewDetails.data.deletedAt)}
                      </div>
                    )}
                  </div>
                </div>
                {viewDetails.verificationStatusUnreadable ? (
                  <div className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                    <div className="font-bold">Verification record cannot be read</div>
                    <div className="mt-1">
                      This row stores{" "}
                      <code className="rounded bg-amber-100 px-1 font-mono">
                        {viewDetails.verificationStatusUnreadable.absent
                          ? "(absent)"
                          : String(
                              viewDetails.verificationStatusUnreadable.storedValue
                            )}
                      </code>{" "}
                      for the verification status, which this build does not
                      recognise, so the seller cannot sign in and the review queue
                      will never list them. Choose the value the record should
                      hold: the repair is written to one row, refused if the row
                      changed since it was read, and recorded against your admin
                      account with both values.
                    </div>
                    {viewDetails.verificationStatusUnreadable.error && (
                      <div className="mt-1 text-amber-800">
                        {viewDetails.verificationStatusUnreadable.error}
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-2">
                      <select
                        value={repairVerificationValue}
                        onChange={(e) =>
                          setRepairVerificationValue(e.target.value)
                        }
                        className="rounded border border-amber-300 bg-white px-2 py-1"
                      >
                        {VERIFICATION_STATUS_CHOICES.map((choice) => (
                          <option key={choice} value={choice}>
                            {choice}
                          </option>
                        ))}
                      </select>
                      <Button
                        variant="outline"
                        disabled={repairVerificationMutation.isPending}
                        onClick={() => {
                          if (!viewEntityId) return;
                          repairVerificationMutation.mutate({
                            id: String(viewEntityId),
                            verificationStatus: repairVerificationValue,
                          });
                        }}
                      >
                        {repairVerificationMutation.isPending
                          ? "Repairing..."
                          : "Repair"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mb-2">
                    <b>Verification:</b>{" "}
                    {viewDetails.data.verificationStatus ?? "-"}
                  </div>
                )}
                {viewDetails.data.shop && (
                  <div className="mb-2">
                    <h3 className="font-bold text-lg mb-1">Shop Info</h3>
                    <div className="grid grid-cols-2 gap-2 mb-2">
                      <div>
                        <b>Name:</b> {viewDetails.data.shop.name}
                      </div>
                      <div>
                        <b>Address:</b> {viewDetails.data.shop.address}
                      </div>
                      <div>
                        <b>Category:</b>{" "}
                        {viewDetails.data.shop.category?.join(", ")}
                      </div>
                      <div>
                        <b>Ratings:</b> {viewDetails.data.shop.ratings ?? "-"}
                      </div>
                      <div>
                        <b>Followers:</b>{" "}
                        {viewDetails.data.shop.followers?.length ?? 0}
                      </div>
                      <div>
                        <b>Created At:</b>{" "}
                        {formatMoment(viewDetails.data.shop.createdAt)}
                      </div>
                      <div>
                        <b>Total Shop Sales:</b> {formatEgp(totalShopSales)}
                      </div>
                      <div>
                        <b>Unique Buyers:</b> {Number(uniqueBuyersCount)}
                      </div>
                      <div>
                        <b>Total Shop Product Value:</b>{" "}
                        {formatEgp(totalProductValue)}
                      </div>
                      <div>
                        <b>Total Purchases Analytics:</b> {totalPurchasesAnalytics}
                      </div>
                    </div>
                    <div className="mb-2">
                      <b>Bio:</b> {viewDetails.data.shop.bio || "-"}
                    </div>
                    <div className="mb-2">
                      <b>Products:</b> {viewDetails.data.shop.products.length}
                    </div>
                    <div>
                      <h4 className="font-semibold mb-1">Products List</h4>
                      {viewDetails.data.shop.products.length === 0 ? (
                        <div className="text-gray-500">No products</div>
                      ) : (
                        <>
                          <table className="w-full text-sm border">
                            <thead>
                              <tr className="bg-gray-100">
                                <th className="p-2">Title</th>
                                <th className="p-2">Category</th>
                                <th className="p-2">Price</th>
                                <th className="p-2">Created</th>
                              </tr>
                            </thead>
                            <tbody>
                              {viewDetails.data.shop.products
                                .slice(
                                  (productPage - 1) * productPageSize,
                                  productPage * productPageSize
                                )
                                .map((prod: any) => (
                                  <tr key={prod.id} className="border-t">
                                    <td className="p-2">{prod.title}</td>
                                    <td className="p-2">{prod.category}</td>
                                    <td className="p-2">{formatEgp(prod.sale_price)}</td>
                                    <td className="p-2">
                                      {formatDay(prod.createdAt)}
                                    </td>
                                  </tr>
                                ))}
                            </tbody>
                          </table>
                          <div className="flex justify-end items-center gap-2 mt-2">
                            <button
                              onClick={() =>
                                setProductPage((p) => Math.max(1, p - 1))
                              }
                              disabled={productPage === 1}
                              className="px-2 py-1 border rounded disabled:opacity-50"
                            >
                              Previous
                            </button>
                            <span>
                              Page {productPage} of{" "}
                              {Math.ceil(
                                viewDetails.data.shop.products.length /
                                  productPageSize
                              )}
                            </span>
                            <button
                              onClick={() =>
                                setProductPage((p) =>
                                  Math.min(
                                    Math.ceil(
                                      viewDetails.data.shop.products.length /
                                        productPageSize
                                    ),
                                    p + 1
                                  )
                                )
                              }
                              disabled={
                                productPage >=
                                Math.ceil(
                                  viewDetails.data.shop.products.length /
                                    productPageSize
                                )
                              }
                              className="px-2 py-1 border rounded disabled:opacity-50"
                            >
                              Next
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })() as React.ReactNode)
        ) : viewDetails?.type === "user" && viewDetails.data ? (
          <div className="space-y-4 max-h-[70vh] overflow-y-auto">
            <div className="mb-2">
              <h3 className="font-bold text-lg mb-1">User Info</h3>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <b>Name:</b> {viewDetails.data.name}
                </div>
                <div>
                  <b>Email:</b> {viewDetails.data.email}
                </div>
                <div>
                  <b>Role:</b> {viewDetails.data.role}
                </div>
                <div>
                  <b>Created At:</b>{" "}
                  {formatMoment(viewDetails.data.createdAt)}
                </div>
                <div>
                  <b>Blocked:</b> {viewDetails.data.isBlocked ? "Yes" : "No"}
                </div>
                <div>
                  <b>Deleted:</b> {viewDetails.data.isDeleted ? "Yes" : "No"}
                </div>
                {viewDetails.data.blockedAt && (
                  <div>
                    <b>Blocked At:</b>{" "}
                    {formatMoment(viewDetails.data.blockedAt)}
                  </div>
                )}
                {viewDetails.data.deletedAt && (
                  <div>
                    <b>Deleted At:</b>{" "}
                    {formatMoment(viewDetails.data.deletedAt)}
                  </div>
                )}
              </div>
            </div>
            <div className="mb-2">
              <b>Paid Orders:</b>{" "}
              {viewDetails.data.ordersSummary?.paidOrders ??
                viewDetails.data.orders.length}
              <br />
              <b>Total Spent:</b>{" "}
              {formatEgp(
                viewDetails.data.ordersSummary?.paidTotal ??
                  viewDetails.data.orders.reduce(
                    (sum: number, o: any) => sum + (o.total || 0),
                    0,
                  ),
              )}
            </div>
            <div>
              <h4 className="font-semibold mb-1">Recent Orders</h4>
              {viewDetails.data.orders.length === 0 ? (
                <div className="text-gray-500">No orders</div>
              ) : (
                <table className="w-full text-sm border">
                  <thead>
                    <tr className="bg-gray-100">
                      <th className="p-2">Order ID</th>
                      <th className="p-2">Total</th>
                      <th className="p-2">Status</th>
                      <th className="p-2">Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewDetails.data.orders.slice(0, 5).map((order: any) => (
                      <tr key={order.id} className="border-t">
                        {/* The number a person says, not the 24 characters: this column is
                            called Order ID, and the full id is what support pastes into a
                            query, not what a person reads off a screen. */}
                        <td className="p-2">{orderReferenceOf(order)}</td>
                        <td className="p-2">{formatEgp(order.total)}</td>
                        <td className="p-2">{order.status}</td>
                        <td className="p-2">
                          {formatDay(order.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        ) : (
          <div className="text-gray-500">No details available.</div>
        )}
      </Modal>

      {/* Users Management Help Modal */}
      <HelpModal
        isOpen={showHelpModal}
        onClose={() => setShowHelpModal(false)}
        title="Users Management Guide"
        description="Learn how to effectively manage users, sellers, and administrators on your platform with comprehensive tools and best practices."
        sections={helpSections}
      />
    </div>
  );
};

export default UsersPage;
