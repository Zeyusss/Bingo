// What the admin blog queue says about a post's author (row 442, the screen half
// of row 378).
//
// The server already refuses to publish a post whose seller account is deleted:
// `publishBlog` answers 409 with `authorState: "deleted"` and writes nothing
// (apps/blog-service/src/controllers/blog.ts:295-303), because both public reads
// require `author: { isDeleted: false }` and a published post would be served to
// nobody. The admin queue rendered nothing about the author, so the admin saw a
// post that would not publish and no reason why.
//
// The data was already on the wire: the admin list selects `isDeleted` and
// `isBlocked` on the author (packages/libs/user-view.ts:218-231, used at
// apps/blog-service/src/controllers/blog.ts:243). The block was the admin-ui
// type, which declared the author as { name, email }.
//
// The two states are not the same fact and must not read alike. A deleted author
// stops the post being served at all. A blocked author does not: the public reads
// filter on `isDeleted` only, so a blocked seller's post still publishes and is
// still visible, and the badge says what the account is rather than claiming
// anything about the post.
export type BlogAuthorState = {
  /** The badge. */
  label: string;
  /**
   * What it means for this post, short enough to sit on the row: an admin
   * scanning the queue should not have to hover to learn why a post will not
   * publish.
   */
  note: string;
};

export const authorStateOf = (
  author?: { isDeleted?: boolean | null; isBlocked?: boolean | null } | null,
): BlogAuthorState | null => {
  if (author?.isDeleted) {
    return {
      label: "Author deleted",
      note: "cannot publish: the seller account is deleted, so the post would not make it visible",
    };
  }
  if (author?.isBlocked) {
    return {
      label: "Author blocked",
      note: "the seller account is blocked; the post can still publish",
    };
  }
  return null;
};
