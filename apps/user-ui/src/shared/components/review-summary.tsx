import React from "react";
import Link from "next/link";
import { reviewSummary } from "apps/user-ui/src/shared/utils/review-summary";

// The line beside the stars: what the rating measures, then how many reviews
// there are. The total is the link to the review list, because that is the
// number the list below it matches.
const ReviewSummary = ({
  rating,
  verifiedCount,
  totalCount,
  href = "#shop-reviews",
}: {
  rating?: number | null;
  verifiedCount?: number;
  totalCount?: number;
  href?: string;
}) => {
  const { ratingLine, totalLine } = reviewSummary(rating, verifiedCount ?? 0, totalCount ?? 0);

  return (
    <span className="text-sm text-gray-600">
      {ratingLine ? `${ratingLine}, ` : ""}
      <Link href={href} className="text-blue-600 hover:underline">
        {totalLine}
      </Link>
    </span>
  );
};

export default ReviewSummary;
