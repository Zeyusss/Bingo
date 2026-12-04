// A deleted account's name must not stay on a public page. The content can
// stay (a review is part of the product's history, a comment is part of the
// thread), but the person behind it is not named any more.
export const DELETED_AUTHOR_NAME = "Deleted user";

type AuthorRow = {
  user?: {
    name?: string | null;
    avatar?: unknown;
    isDeleted?: boolean | null;
  } | null;
};

/** Replaces a deleted author's name and avatar; leaves everything else alone. */
export const maskDeletedAuthor = <T extends AuthorRow>(row: T): T => {
  const user = row?.user;
  if (!user || !user.isDeleted) return row;
  return {
    ...row,
    user: { ...user, name: DELETED_AUTHOR_NAME, avatar: null },
  };
};

export const maskDeletedAuthors = <T extends AuthorRow>(rows: T[]): T[] =>
  rows.map(maskDeletedAuthor);
