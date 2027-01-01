// One place where the columns of a user or seller document are decided.
//
// The admin and blog endpoints used to say `omit: { password: true }`. A
// blocklist is the wrong shape for a document that keeps a password: it means
// every column added to `users` later is exposed by default until somebody
// remembers to add it. That has already happened here - `tokenVersion` sits on
// `users` and leaves through all of these endpoints, and `sellers` carries the
// identity documents a seller uploads for verification (`idFrontImage`,
// `idBackImage`, `personalImage`, `contractSignedImage`), which no screen reads.
//
// So the fields are named per audience instead: a list screen, a detail screen,
// a mutation response and a public byline each get what their consumer reads,
// and nothing else.
//
// The query and the response are picked through the same constant, so a query
// that diverges from it cannot widen the response - that is what the old
// `include: { orders: true }` was, and what `pickFields` at the boundary stops.
// Widening the constant widens both sides together, and that is the one place to
// decide it: a column added there is a column this API now sends, and the detail
// spec's fixture is pinned to the same list so the decision cannot be made by
// accident.
//
// The shape is the one the order endpoints took in #562: a view per audience,
// and `pickFields` at the response boundary.

/** Keeps only the listed fields, so a wider query cannot widen the response. */
export const pickFields = (row: any, fields: Record<string, any>): any => {
  if (!row) return row;
  return Object.fromEntries(
    Object.entries(fields).map(([key, spec]) => {
      const value = row?.[key];
      if (spec && typeof spec === "object" && "select" in spec) {
        // A relation can be one row or a list of them: pick through the same
        // spec either way, so a list cannot carry a column the view drops.
        if (Array.isArray(value)) return [key, value.map((row) => pickFields(row, spec.select))];
        if (value && typeof value === "object") return [key, pickFields(value, spec.select)];
      }
      return [key, value];
    })
  );
};

export type UserAudience = "adminList" | "adminDetail" | "adminMutation";

// The user table's columns: the name, the handle and the state the row shows.
const USER_ADMIN_LIST = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  isBlocked: true,
  isDeleted: true,
  createdAt: true,
} as const;

// The detail panel adds the timestamps behind those flags.
const USER_ADMIN_DETAIL = {
  ...USER_ADMIN_LIST,
  updatedAt: true,
  deletedAt: true,
  blockedAt: true,
} as const;

// A block, a restore, a role change: the caller needs to name what it changed
// and print its state, not to receive the row it already had.
const USER_ADMIN_MUTATION = { ...USER_ADMIN_LIST } as const;

/** The columns a user document may carry to a staff screen. */
export const userView = (audience: UserAudience): Record<string, true> =>
  audience === "adminDetail"
    ? { ...USER_ADMIN_DETAIL }
    : audience === "adminMutation"
      ? { ...USER_ADMIN_MUTATION }
      : { ...USER_ADMIN_LIST };

export type SellerAudience = "adminList" | "adminDetail" | "adminMutation";

// The seller table's columns. `phone_number` and `country` are the seller
// model's own names, and the verification state is what the row's badge reads.
const SELLER_ADMIN_LIST = {
  id: true,
  name: true,
  email: true,
  phone_number: true,
  country: true,
  isVerified: true,
  verificationStatus: true,
  isBlocked: true,
  isDeleted: true,
  createdAt: true,
} as const;

// The detail panel adds the review trail and the shop the seller trades under.
// The uploaded identity documents stay out: they are file ids on the row, no
// screen renders them, and they are the most sensitive thing on the document.
// The shop panel on the seller's detail screen: the facts it prints, the
// product rows its table lists, and the follower count. The product columns are
// the four the table renders plus the two the totals are summed from.
export const SHOP_DETAIL_VIEW = {
  id: true,
  name: true,
  address: true,
  category: true,
  bio: true,
  ratings: true,
  createdAt: true,
  followers: { select: { id: true } },
  products: {
    select: {
      id: true,
      title: true,
      category: true,
      sale_price: true,
      // The panel's product value falls back to it when there is no sale price.
      regular_price: true,
      createdAt: true,
      isDeleted: true,
    },
  },
} as const;

const SELLER_ADMIN_DETAIL = {
  ...SELLER_ADMIN_LIST,
  updatedAt: true,
  deletedAt: true,
  blockedAt: true,
  termsAccepted: true,
  termsAcceptedAt: true,
  verificationSubmittedAt: true,
  verificationReviewedAt: true,
  verificationNotes: true,
  // The per-seller release hold, so the detail panel reads the value it can change instead of
  // fetching it from a second endpoint.
  releaseDelayDays: true,
  shop: { select: { ...SHOP_DETAIL_VIEW } },
} as const;

const SELLER_ADMIN_MUTATION = { ...SELLER_ADMIN_LIST } as const;

/** The columns a seller document may carry to a staff screen. */
export const sellerView = (audience: SellerAudience): Record<string, any> =>
  audience === "adminDetail"
    ? { ...SELLER_ADMIN_DETAIL }
    : audience === "adminMutation"
      ? { ...SELLER_ADMIN_MUTATION }
      : { ...SELLER_ADMIN_LIST };

// The seller detail screen is a genuinely whole-object admin screen, so it is
// projected explicitly rather than narrowed by guesswork: the view above is the
// response, and this is the query, which also fetches the shop's orders so the
// handler can sum the shop's sales. The orders are not in the response view -
// a detail screen that prints one total has no business receiving every order.
export const sellerDetailSelect = () => ({
  ...SELLER_ADMIN_DETAIL,
  shop: {
    select: {
      ...SHOP_DETAIL_VIEW,
      // refundedMinor and refundStatus are read by the handler's net total and
      // dropped by the response view, like the rest of this select. userId is
      // read for the distinct-buyer count and dropped the same way (row 422).
      orders: {
        select: {
          userId: true,
          total: true,
          status: true,
          isDeleted: true,
          refundedMinor: true,
          refundSettledMinor: true,
          refundStatus: true,
          refundUnattributedAt: true,
          // The fold's snapshot. The handler's net total is priced from the columns AND from this,
          // because a row whose log says the refund happened while no column carries a figure was
          // being summed at its whole total. It is read here and dropped the same way the money
          // columns above are: the orders are not in the response view at all.
          stateProjection: true,
          stateVersion: true,
        },
      },
    },
  },
});

// The user detail panel prints the user's order count and the five most recent
// orders' id, total, status and date, so those four columns ride with it. The
// orders are picked through their own view, not passed through.
const USER_DETAIL_ORDER_VIEW = {
  id: true,
  total: true,
  status: true,
  createdAt: true,
  // The panel's Total Spent is net of refunds, which needs both of these; they
  // are read by the handler and never reach the response.
  refundedMinor: true,
  refundSettledMinor: true,
  refundStatus: true,
  refundUnattributedAt: true,
} as const;

export const userDetailSelect = () => ({
  ...USER_ADMIN_DETAIL,
  orders: { select: USER_DETAIL_ORDER_VIEW },
});

export const pickUserDetail = (user: any) => pickFields(user, userDetailSelect());

// A blog post's byline is public: the author's name, the id the post page links
// back to the shop with, the avatar the card prints, and whether the seller is
// blocked so the page can say the shop is no longer active (row 354).
//
// `isBlocked` is here because the endpoint grew it and this constant did not
// (row 379): the inline selects the reads used carried it, the shared view did
// not, so adopting the view as it stood would have dropped the flag from the
// page. That is the drift the row describes, and it had already happened.
export const BLOG_AUTHOR_VIEW = {
  id: true,
  name: true,
  isBlocked: true,
  shop: { select: { avatar: { select: { url: true } } } },
} as const;

export const blogAuthorSelect = (): Record<string, any> => ({ ...BLOG_AUTHOR_VIEW });

export const pickBlogAuthor = (author: any) => pickFields(author, BLOG_AUTHOR_VIEW);

// The admin blog list is a different audience: it prints the author's name and
// email so a reviewer can tell two posts by the same seller apart. It does not
// need the shop avatar and it never needs the seller row.
//
// Row 378: it does need the author's state. A deleted seller's post can be
// accepted and still be served to nobody, so the moderation list has to be able
// to say why - otherwise the queue offers a Publish button that cannot work.
const BLOG_ADMIN_AUTHOR_VIEW = {
  id: true,
  name: true,
  email: true,
  isDeleted: true,
  isBlocked: true,
} as const;

export const blogAdminAuthorSelect = (): Record<string, any> => ({
  ...BLOG_ADMIN_AUTHOR_VIEW,
});

export const pickBlogAdminAuthor = (author: any) =>
  pickFields(author, BLOG_ADMIN_AUTHOR_VIEW);
