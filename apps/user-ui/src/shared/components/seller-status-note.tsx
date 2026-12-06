import React from "react";

// A seller who has been blocked keeps her articles published - readers come to
// this site, not to hers - so the article carries a status on its author
// instead of disappearing (row 354, the owner's ruling).
//
// The wording is deliberately a status and not a warning: it says what is true
// without announcing that she was banned, and it does not editorialise. The
// word "blocked" never reaches a buyer.
export const SELLER_INACTIVE_NOTE = "This seller is no longer active on Bingo.";

// On a list card the author's name lives in a pill over the cover image and the
// note lands in the text column below the date and the title, so "This seller"
// has nothing beside it to point at and reads as the first line of the summary.
// Naming her makes the sentence stand on its own there. The detail page keeps
// "This seller", where the name sits directly above it (row 354, the reviewer's
// read of the card).
export const sellerInactiveNote = (name?: string | null) => {
  const named = name?.trim();
  return named ? `${named} is no longer active on Bingo.` : SELLER_INACTIVE_NOTE;
};

const SellerStatusNote = ({
  isBlocked,
  name,
  className = "text-xs text-gray-500",
}: {
  isBlocked?: boolean;
  name?: string | null;
  className?: string;
}) => {
  if (!isBlocked) return null;
  return <p className={className}>{sellerInactiveNote(name)}</p>;
};

export default SellerStatusNote;
