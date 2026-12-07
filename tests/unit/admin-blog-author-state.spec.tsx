/**
 * @jest-environment jsdom
 */
// Row 442, the screen half of 378: the server refuses to publish a post whose
// author is deleted, and answers with `authorState: "deleted"` - but the admin
// queue rendered nothing about the author's state, so an admin saw a post that
// would not publish and no reason why. The block was a type, not a feature: the
// admin list already selects `isDeleted` and `isBlocked` on the author
// (packages/libs/user-view.ts:218-231, apps/blog-service/src/controllers/blog.ts:243)
// and apps/admin-ui/src/hooks/useBlogs.ts declared the author as { name, email }.
//
// The badge is the queue's only warning before the click, so it has to be on the
// row and not only in the panel that opens after it.
const state: { current: any } = { current: null };

jest.mock("apps/admin-ui/src/hooks/useBlogs", () => ({
  useAllBlogs: () => ({ data: state.current.blogs, isLoading: false, error: null }),
  usePublishBlog: () => ({ mutate: jest.fn(), isPending: false }),
  useRejectBlog: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteBlog: () => ({ mutate: jest.fn(), isPending: false }),
  useCommentReports: () => ({ data: [], isLoading: false }),
  useReviewCommentReport: () => ({ mutate: jest.fn(), isPending: false }),
}));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import AdminBlogReviewPage from "../../apps/admin-ui/src/app/dashboard/blog/page";

const blog = (author: Record<string, unknown>) => ({
  id: "b1",
  title: "A post",
  content: "<p>body</p>",
  status: "Pending",
  author: { name: "Seller", email: "seller@example.com", ...author },
  createdAt: "2026-12-07T09:00:00.000Z",
  updatedAt: "2026-12-07T09:00:00.000Z",
});

const text = () => document.body.textContent ?? "";

beforeEach(() => {
  state.current = { blogs: [blog({})] };
});

afterEach(cleanup);

describe("admin blog queue: the author's state", () => {
  it("warns on the row when the author is deleted, so the refusal is not a surprise", () => {
    state.current = { blogs: [blog({ isDeleted: true })] };
    render(<AdminBlogReviewPage />);
    expect(text()).toContain("Author deleted");
    // The reason is on the row, not only in a tooltip: an admin scanning the
    // queue should not have to hover to learn why the post will not publish.
    expect(text()).toMatch(/cannot publish/i);
  });

  it("names a blocked author without claiming the post cannot publish", () => {
    state.current = { blogs: [blog({ isBlocked: true })] };
    render(<AdminBlogReviewPage />);
    expect(text()).toContain("Author blocked");
    // A blocked seller's post still publishes, so the badge must not borrow the
    // deleted author's consequence.
    expect(text()).not.toMatch(/cannot publish/i);
  });

  it("says nothing about a healthy author", () => {
    render(<AdminBlogReviewPage />);
    expect(text()).not.toContain("Author deleted");
    expect(text()).not.toContain("Author blocked");
  });

  // The badge and the button have to agree. Once the row says the post cannot
  // publish, an enabled green Accept beside it is an action the server refuses
  // with a 409, and the badge is what makes that contradiction visible.
  it("does not offer Accept for a deleted author, and says why in the tooltip", () => {
    state.current = { blogs: [blog({ isDeleted: true })] };
    render(<AdminBlogReviewPage />);
    const accept = Array.from(document.querySelectorAll("button")).find((button) =>
      (button.getAttribute("title") ?? "").startsWith("Accept is unavailable"),
    ) as HTMLButtonElement | undefined;
    expect(accept).toBeTruthy();
    expect(accept!.disabled).toBe(true);
    expect(accept!.getAttribute("title")).toMatch(/cannot publish/i);

    cleanup();
    state.current = { blogs: [blog({ isBlocked: true })] };
    render(<AdminBlogReviewPage />);
    const enabled = Array.from(document.querySelectorAll("button")).find(
      (button) => button.getAttribute("title") === "Accept blog",
    ) as HTMLButtonElement | undefined;
    expect(enabled).toBeTruthy();
    expect(enabled!.disabled).toBe(false);
  });
});
