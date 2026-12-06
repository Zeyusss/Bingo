// The sentence beside a product's stars.
//
// Two different numbers live on a product page and they used to share one
// figure. The stars come from products.ratings, the average over reviews whose
// buyer still has a standing order (a verified purchase: the review was written
// on a delivered order that has not since been refunded, disputed or deleted).
// The list under it shows every public review, including the ones whose order
// stopped standing afterwards - a real purchase, later refunded.
//
// Neither set is wrong, so the page names both instead of picking one. A single
// number would either hide real reviews from buyers who did receive the product
// or let a refunded order move the rating; naming both changes no behaviour and
// hides nothing.
//
// Keep the wording here, not in the page, so the singular and plural forms are
// in one place and the copy can be read as a buyer would read it.
export type ReviewSummary = {
  /** "4.5 from 1 verified purchase", or "" when nothing is verified yet. */
  ratingLine: string;
  /** "3 reviews in total", or "No reviews yet". */
  totalLine: string;
};

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

export const reviewSummary = (
  rating: number | null | undefined,
  verifiedCount: number,
  totalCount: number,
): ReviewSummary => {
  const verified = Math.max(0, Math.floor(verifiedCount || 0));
  const total = Math.max(0, Math.floor(totalCount || 0));

  if (total === 0) return { ratingLine: "", totalLine: "No reviews yet" };

  const totalLine = `${total} ${plural(total, "review", "reviews")} in total`;
  if (verified === 0) {
    // Nothing to average, so the page must not claim a rating it cannot back.
    return { ratingLine: "No verified purchases yet", totalLine };
  }

  const stars = Number(rating ?? 0);
  const shown = Number.isFinite(stars) ? Math.max(0, Math.min(5, stars)).toFixed(1) : "0.0";
  return {
    ratingLine: `${shown} from ${verified} ${plural(verified, "verified purchase", "verified purchases")}`,
    totalLine,
  };
};
