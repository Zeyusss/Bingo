"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Star } from "lucide-react";
import Image from "next/image";
import { useState } from "react";
import axiosInstance from "../../../utils/axiosInstance";
import useUser from "../../../hooks/useUser";
import { formatDay } from "@packages/utils/date";
import { reviewWindowDay } from "@packages/utils/review-window";

const ProductReviews = ({ productId }: { productId: string }) => {
  const { user } = useUser();
  const queryClient = useQueryClient();

  const [showReviewForm, setShowReviewForm] = useState(false);
  const [editingReview, setEditingReview] = useState(false);
  // Unchosen until the buyer picks a star. A default of five here published a five-star rating
  // on every review whose author never touched the stars, which is the form putting an opinion
  // in a buyer's mouth - and it makes every rating on the product worth nothing.
  const [reviewRating, setReviewRating] = useState<number | null>(null);
  const [reviewText, setReviewText] = useState("");

  const { data: reviews, isLoading: isReviewsLoading } = useQuery({
    queryKey: ["product-reviews", productId],
    queryFn: async () => {
      const res = await axiosInstance.get(
        `/product/api/get-reviews/${productId}?page=1&limit=10`
      );
      return res.data.reviews;
    },
    staleTime: 1000 * 60 * 5,
    enabled: !!productId,
  });

  // The window comes with the review: the endpoint answers both, so the page can say the day a
  // review can no longer be changed instead of offering a button the server will refuse. `open`
  // is null when this buyer has no delivered order of the product yet, which is a different
  // answer from a window that has closed.
  const { data: userReviewPayload } = useQuery({
    queryKey: ["product-user-review", productId, user?.id],
    queryFn: async () => {
      if (!user?.id) return null;
      const res = await axiosInstance.get(
        `/product/api/get-user-review/${productId}`
      );
      return res.data;
    },
    enabled: !!user?.id && !!productId,
    staleTime: 1000 * 60 * 5,
  });
  const userReview = userReviewPayload?.userReview ?? null;
  const reviewWindow = userReviewPayload?.reviewWindow ?? null;
  // The same function the server's refusal uses, not the page's own date format. The two formats
  // disagreed by a day on the same instant: the refusal prints the UTC day, and `formatDay` prints
  // the reader's, so a window closing at 22:30 UTC read "12 March" in the refusal and "13 Mar" on
  // the page. One fact, one day.
  const reviewClosesOn = reviewWindow?.closesAt ? reviewWindowDay(new Date(reviewWindow.closesAt)) : null;

  const createReviewMutation = useMutation({
    mutationFn: async () => {
      // The request never carries a rating the buyer did not choose. The button's guard already
      // stops this, and the guard is not the only caller this function can have.
      if (reviewRating === null) return;
      await axiosInstance.post(`/product/api/create-review`, {
        productId,
        rating: reviewRating,
        reviews: reviewText,
      });
    },
    onSuccess: () => {
      setReviewText("");
      setReviewRating(null);
      setShowReviewForm(false);
      queryClient.invalidateQueries({ queryKey: ["product-reviews", productId] });
      queryClient.invalidateQueries({ queryKey: ["product-user-review", productId, user?.id] });
    },
    onError: () => {
      console.error("Failed to create review");
    },
  });

  // A change keeps the review's row and its createdAt, which is the difference between this and
  // deleting the review and writing it again: the seller sees one review that changed, rather
  // than one that vanished.
  const updateReviewMutation = useMutation({
    mutationFn: async () => {
      if (reviewRating === null) return;
      await axiosInstance.patch(`/product/api/update-review`, {
        reviewId: userReview?.id,
        rating: reviewRating,
        reviews: reviewText,
      });
    },
    onSuccess: () => {
      setEditingReview(false);
      setReviewText("");
      setReviewRating(null);
      queryClient.invalidateQueries({ queryKey: ["product-reviews", productId] });
      queryClient.invalidateQueries({ queryKey: ["product-user-review", productId, user?.id] });
    },
    onError: () => {
      console.error("Failed to update review");
    },
  });

  const deleteReviewMutation = useMutation({
    mutationFn: async (reviewId: string) => {
      await axiosInstance.delete(`/product/api/delete-review`, {
        data: { reviewId },
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["product-reviews", productId] });
      queryClient.invalidateQueries({ queryKey: ["product-user-review", productId, user?.id] });
    },
    onError: () => {
      console.error("Failed to delete review");
    },
  });

  return (
    <div className="p-4">
      {/* User's Review Section */}
      {user && userReview && (
        <div className="mb-6 p-4 bg-blue-50 rounded-lg border border-blue-200">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-semibold text-blue-900">Your Review</h3>
            {/* Both controls are the same window: changing a review and deleting one are the same
                write as far as the policy is concerned, and a Delete offered after the window and
                then irreversible would be the worse screen. */}
            {reviewWindow?.open === false ? null : (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    setEditingReview(true);
                    setReviewRating(userReview.rating);
                    setReviewText(userReview.reviews ?? "");
                  }}
                  disabled={editingReview}
                  className="px-3 py-1 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                >
                  Edit
                </button>
                <button
                  onClick={() => deleteReviewMutation.mutate(userReview.id)}
                  disabled={deleteReviewMutation.isPending}
                  className="px-3 py-1 text-sm bg-red-500 text-white rounded hover:bg-red-600 disabled:opacity-50"
                >
                  {deleteReviewMutation.isPending ? "Deleting..." : "Delete"}
                </button>
              </div>
            )}
          </div>
          {editingReview ? (
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">Rating:</span>
                {Array.from({ length: 5 }).map((_, i) => (
                  <button
                    key={i}
                    onClick={() => setReviewRating(i + 1)}
                    className="focus:outline-none"
                  >
                    <Star
                      size={20}
                      fill={reviewRating !== null && i < reviewRating ? "#fbbf24" : "#e5e7eb"}
                      className="text-yellow-400 hover:scale-110 transition"
                    />
                  </button>
                ))}
              </div>
              <textarea
                value={reviewText}
                onChange={(e) => setReviewText(e.target.value)}
                className="w-full p-3 border border-gray-300 rounded-lg resize-none"
                rows={3}
              />
              <div className="flex gap-2">
                <button
                  onClick={() => updateReviewMutation.mutate()}
                  disabled={!reviewText.trim() || reviewRating === null || updateReviewMutation.isPending}
                  className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  {updateReviewMutation.isPending ? "Saving..." : "Save changes"}
                </button>
                <button
                  onClick={() => {
                    setEditingReview(false);
                    setReviewText("");
                    setReviewRating(null);
                  }}
                  className="px-4 py-2 bg-gray-300 text-gray-700 rounded-lg hover:bg-gray-400"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 mb-2">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Star
                    key={i}
                    size={16}
                    fill={i < userReview.rating ? "#fbbf24" : "#e5e7eb"}
                    className="text-yellow-400"
                  />
                ))}
              </div>
              <p className="text-slate-700">{userReview.reviews}</p>
            </>
          )}
          <span className="text-xs text-gray-500 mt-2 block">
            {formatDay(userReview.createdAt)}
          </span>
          {/* The day the window closes, on the review itself: the number belongs where a buyer
              reads it, not only in the policy and not only in the server's refusal. */}
          {reviewWindow?.open === false ? (
            <span className="text-xs text-amber-700 mt-1 block">
              {reviewClosesOn
                ? `This review can no longer be changed. The window closed on ${reviewClosesOn}.`
                : "This review can no longer be changed."}
            </span>
          ) : reviewClosesOn ? (
            <span className="text-xs text-gray-500 mt-1 block">
              {`You can change this review until ${reviewClosesOn}.`}
            </span>
          ) : null}
        </div>
      )}

      {/* Review Form */}
      {user && !userReview && (
        <div className="mb-6 p-4 bg-white rounded-lg border">
          {reviewWindow?.open === false ? (
            // A window that has closed says so before the click, rather than offering a button
            // whose only outcome is a refusal from the server.
            <p className="text-sm text-amber-700">
              {reviewClosesOn
                ? `A review of this order can be written until ${reviewClosesOn}. That window has closed, so a review can no longer be written here.`
                : "A review of this order can no longer be written here."}
            </p>
          ) : !showReviewForm ? (
            <button
              onClick={() => setShowReviewForm(true)}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition"
            >
              Write a Review
            </button>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">Rating:</span>
                {Array.from({ length: 5 }).map((_, i) => (
                  <button
                    key={i}
                    onClick={() => setReviewRating(i + 1)}
                    className="focus:outline-none"
                  >
                    <Star
                      size={20}
                      fill={reviewRating !== null && i < reviewRating ? "#fbbf24" : "#e5e7eb"}
                      className="text-yellow-400 hover:scale-110 transition"
                    />
                  </button>
                ))}
              </div>
              <textarea
                value={reviewText}
                onChange={(e) => setReviewText(e.target.value)}
                placeholder="Write your review..."
                className="w-full p-3 border border-gray-300 rounded-lg resize-none"
                rows={3}
              />
              <div className="flex gap-2">
                <button
                  onClick={() => createReviewMutation.mutate()}
                  disabled={!reviewText.trim() || reviewRating === null || createReviewMutation.isPending}
                  className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
                >
                  {createReviewMutation.isPending ? "Submitting..." : "Submit Review"}
                </button>
                <button
                  onClick={() => {
                    setShowReviewForm(false);
                    setReviewText("");
                    setReviewRating(null);
                  }}
                  className="px-4 py-2 bg-gray-300 text-gray-700 rounded-lg hover:bg-gray-400"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {isReviewsLoading && (
        <div className="space-y-4">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="h-24 bg-gray-300 animate-pulse rounded-lg" />
          ))}
        </div>
      )}

      {reviews?.map((review: any) => (
        <div key={review.id} className="border-b border-gray-300 py-4 last:border-b-0">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-full bg-gray-300 flex items-center justify-center">
              <Image
                src={review.user?.avatar?.url || "/assets/default-avatar.svg"}
                alt={review.user?.name || "User"}
                width={40}
                height={40}
                className="rounded-full object-cover"
              />
            </div>
            <div className="flex-1">
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-900">
                    {review.user?.name || "Anonymous"}
                  </span>
                  <div className="flex items-center gap-1">
                    {Array.from({ length: 5 }).map((_, i) => (
                      <Star
                        key={i}
                        size={14}
                        fill={i < review.rating ? "#fbbf24" : "#e5e7eb"}
                        className="text-yellow-400"
                      />
                    ))}
                  </div>
                </div>
                {user && userReview?.id === review.id && (
                  <button
                    onClick={() => deleteReviewMutation.mutate(review.id)}
                    disabled={deleteReviewMutation.isPending}
                    className="px-2 py-1 text-xs bg-red-500 text-white rounded hover:bg-red-600 disabled:opacity-50"
                  >
                    {deleteReviewMutation.isPending ? "Deleting..." : "Delete"}
                  </button>
                )}
              </div>
              <p className="text-slate-700 text-sm">{review.reviews}</p>
              <span className="text-xs text-gray-500 mt-2 block">
                {formatDay(review.createdAt)}
              </span>
            </div>
          </div>
        </div>
      ))}

      {reviews?.length === 0 && (
        <p className="text-center py-5 text-slate-600">No reviews available yet!</p>
      )}
    </div>
  );
};

export default ProductReviews;
