import { resolveCategoryValues } from "@packages/libs/validation/categories";

/**
 * The words a filtered listing prints in its hero: the h1, and the crumb the page is on.
 *
 * The list this reads is the one the drawer is built from (CATEGORY_OPTIONS), so the slug a
 * `?categories=jewelry` link carries and the label a buyer tapped cannot drift apart again - which
 * is how the page came to head "jewelry" under a drawer button reading "Jewelry & Accessories".
 */
export type CategoryHeadline = {
  /** The h1: a name when one thing is listed, a summary when a set is. */
  heading: string;
  /** The crumb for the page itself, or null when no filter is applied and nothing follows it. */
  crumbTail: string | null;
  /**
   * Whether the heading summarises a set rather than naming one thing. The hero sets a summary
   * smaller than a name, because a name is set as a name and a set with a count is a summary -
   * which is a fact about what the heading is saying, not about how wide the window is.
   */
  summarisesSet: boolean;
};

const UNFILTERED = "All Products";

export const categoryHeadline = (selected: string[]): CategoryHeadline => {
  // resolveCategoryValues takes either shape - the slug a link carries, the stored label a product
  // carries, or a value a seller typed that is on no list - and returns the label for the two it
  // knows. An unknown value comes back as it was given rather than as a guess, so a category the
  // list has never heard of still prints something true.
  const labels = resolveCategoryValues(selected);

  if (labels.length === 0) return { heading: UNFILTERED, crumbTail: null, summarisesSet: false };
  if (labels.length === 1) {
    return { heading: labels[0], crumbTail: labels[0], summarisesSet: false };
  }

  // One label cannot honestly stand for three: naming the first would make the page claim a filter
  // it does not have. So the heading names the first and counts the rest - the set is still named -
  // and the crumb carries the count on its own, where a count is a fact about the filter rather
  // than the page's name.
  return {
    heading: `${labels[0]} + ${labels.length - 1} more`,
    crumbTail: `${labels.length} categories`,
    summarisesSet: true,
  };
};
