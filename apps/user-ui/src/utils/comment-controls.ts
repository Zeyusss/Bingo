/**
 * Row 439: whether a comment on this page is the reader's own.
 *
 * The public comments payload no longer names the commenter's account, so the page
 * cannot compare the reader's id against the author's. It asks its own authenticated
 * read which comment ids are its own and asks this instead.
 *
 * A set that has not loaded, or whose request failed, answers false on purpose. The
 * reader then sees the Report control on every comment, which is the safe half to
 * keep: losing Edit on your own comment for a moment is a smaller harm than losing
 * Report on somebody else's.
 */
export const ownsComment = (
  commentId: string,
  myCommentIds?: string[] | null
): boolean => Array.isArray(myCommentIds) && myCommentIds.includes(commentId);
