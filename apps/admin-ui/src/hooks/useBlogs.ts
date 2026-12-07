import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "../utils/axiosInstance";
import { toast } from "react-hot-toast";

// Row 299: these calls go through the shared instance, not bare axios. The
// blog service now checks the double-submit token on every write, and the token
// is attached by the instance's request interceptor - a bare axios call would
// reach the service with the admin cookie and no header, and be refused.
const API_URL = "/blogs";


interface Blog {
  id: string;
  title: string;
  content: string;
  status: "Pending" | "Accepted" | "Rejected";
  // The admin list selects the author's state as well as their name and email
  // (packages/libs/user-view.ts:218-231), and the queue needs it: a deleted
  // author stops the post publishing, a blocked one does not (row 442).
  author: {
    id?: string;
    name: string;
    email: string;
    isDeleted?: boolean;
    isBlocked?: boolean;
  };
  createdAt: string;
  updatedAt: string;
}

interface CommentReport {
  id: string;
  reason: string;
  description?: string;
  status: "PENDING" | "REVIEWED" | "DISMISSED";
  createdAt: string;
  reviewedAt?: string;
  comment: {
    id: string;
    content: string;
    user: {
      id: string;
      name: string;
      email: string;
    };
    blog: {
      id: string;
      title: string;
    };
  };
  reporter: {
    id: string;
    name: string;
    email: string;
  };
  reviewer?: {
    id: string;
    name: string;
    email: string;
  };
}


const fetchAllBlogs = async (status?: string): Promise<Blog[]> => {

  const { data } = await axiosInstance.get(`${API_URL}/admin/all`, {
    params: { status },
    withCredentials: true,
  });
  return data.data;
};

export const useAllBlogs = (status?: string) => {
  return useQuery<Blog[], Error>({
    queryKey: ["allBlogs", status],
    queryFn: () => fetchAllBlogs(status),
  });
};


const publishBlog = async (blogId: string) => {

  const { data } = await axiosInstance.put(
    `${API_URL}/admin/${blogId}/publish`,
    {},
    { withCredentials: true }
  );
  return data;
};

export const usePublishBlog = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: publishBlog,
    onSuccess: () => {
      toast.success("Blog published successfully!");
      queryClient.invalidateQueries({ queryKey: ["allBlogs"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to publish blog.");
    },
  });
};

const rejectBlog = async (blogId: string) => {

  const { data } = await axiosInstance.put(
    `${API_URL}/admin/${blogId}/reject`,
    {},
    { withCredentials: true }
  );
  return data;
};

export const useRejectBlog = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: rejectBlog,
    onSuccess: () => {
      toast.success("Blog rejected successfully!");
      queryClient.invalidateQueries({ queryKey: ["allBlogs"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to reject blog.");
    },
  });
};


const deleteBlog = async (blogId: string) => {
  const { data } = await axiosInstance.delete(`${API_URL}/admin/${blogId}`, {
    withCredentials: true,
  });
  return data;
};

export const useDeleteBlog = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deleteBlog,
    onSuccess: () => {
      toast.success("Blog removed.");
      queryClient.invalidateQueries({ queryKey: ["allBlogs"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to remove blog.");
    },
  });
};

const fetchCommentReports = async (status?: string): Promise<CommentReport[]> => {
  const { data } = await axiosInstance.get(`${API_URL}/admin/reports`, {
    params: { status },
    withCredentials: true,
  });
  return data.data;
};

export const useCommentReports = (status?: string) => {
  return useQuery<CommentReport[], Error>({
    queryKey: ["commentReports", status],
    queryFn: () => fetchCommentReports(status),
  });
};


const reviewCommentReport = async (reportId: string, action: "REVIEWED" | "DISMISSED", deleteComment?: boolean) => {
  const { data } = await axiosInstance.put(
    `${API_URL}/admin/reports/${reportId}/review`,
    { action, deleteComment },
    { withCredentials: true }
  );
  return data;
};

export const useReviewCommentReport = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ reportId, action, deleteComment }: { reportId: string; action: "REVIEWED" | "DISMISSED"; deleteComment?: boolean }) =>
      reviewCommentReport(reportId, action, deleteComment),
    onSuccess: () => {
      toast.success("Report reviewed successfully!");
      queryClient.invalidateQueries({ queryKey: ["commentReports"] });
    },
    onError: (error: any) => {
      toast.error(error?.response?.data?.message || "Failed to review report.");
    },
  });
};
