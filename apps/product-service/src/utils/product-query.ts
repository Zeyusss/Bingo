// Sorting and searching for the product listings. The listing endpoints used
// to accept a sort and a search term and then ignore both, so the buyer-facing
// pages re-sorted and title-filtered the twelve rows they happened to have.
// These helpers keep the work in the query, where pagination can see it.

const MAX_TOKENS = 6;
const MAX_TOKEN_LENGTH = 40;

// "Red shoes" must find "Red running shoes": matching the whole phrase against
// the title does not. Split into words and require each one somewhere.
export const tokenizeSearch = (query: unknown): string[] => {
  if (typeof query !== "string") return [];
  const tokens: string[] = [];
  for (const raw of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    const token = raw.slice(0, MAX_TOKEN_LENGTH);
    if (!token) continue;
    if (!tokens.includes(token)) tokens.push(token);
    if (tokens.length >= MAX_TOKENS) break;
  }
  return tokens;
};

// One clause per token, all of which must match, each allowed to match in any
// of the fields a buyer would expect. An empty token list means "no search".
export const buildSearchClause = (
  tokens: string[],
  options: { detailedDescription?: boolean } = {},
): Record<string, any>[] =>
  tokens.map((token) => ({
    OR: [
      { title: { contains: token, mode: "insensitive" } },
      { short_description: { contains: token, mode: "insensitive" } },
      ...(options.detailedDescription
        ? [{ detailed_description: { contains: token, mode: "insensitive" } }]
        : []),
      { category: { contains: token, mode: "insensitive" } },
      { tags: { has: token } },
    ],
  }));

// The listing pages send "price-low"/"price-high"; older callers and the search
// API send "price_low". Both mean the same order.
export const buildProductSortOrder = (sort: unknown): Record<string, any> => {
  switch (typeof sort === "string" ? sort.toLowerCase() : "") {
    case "price-low":
    case "price_low":
      return { sale_price: "asc" };
    case "price-high":
    case "price_high":
      return { sale_price: "desc" };
    case "average":
    case "rating":
      return { ratings: "desc" };
    case "popular":
    case "best-selling":
      return { totalSales: "desc" };
    case "oldest":
      return { createdAt: "asc" };
    case "newest":
    default:
      // Newest first is the default, and it has to be explicit: without an
      // orderBy the database returns page N in an arbitrary order.
      return { createdAt: "desc" };
  }
};
