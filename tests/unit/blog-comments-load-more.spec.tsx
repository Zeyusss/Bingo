/**
 * @jest-environment jsdom
 */
// Row 377, the page half. The endpoint is only half the row: the detail page
// used to show whatever comments one response happened to carry, with no way to
// ask for more. This mounts the real page, lets the real useBlogComments hook
// run against a stubbed transport, and checks three things a reader would
// notice: the heading counts the comments that exist rather than the ones
// loaded, the first page renders, and Load more fetches the next page and adds
// to the list. Then it checks the control is gone when there is nothing left.
//
// What this does not prove: that the server pages correctly (that is
// blog-comments-pagination.spec.ts), or anything about layout and styling.
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ blogId: "a".repeat(24) }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/blogs",
}));
jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: (props: any) => React.createElement("a", { href: props.href }, props.children),
}));
jest.mock("react-hot-toast", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: null, isLoading: false }),
}));

const blogDouble = {
  id: "a".repeat(24),
  title: "A post about pagination",
  content: "<p>Body</p>",
  coverImage: "https://img/cover.webp",
  createdAt: "2026-12-01T10:00:00.000Z",
  likesCount: 2,
  commentsCount: 40,
  status: "Accepted",
  author: { id: "seller-1", name: "Seller", isBlocked: false, shop: { avatar: null } },
  comments: [],
};

jest.mock("apps/user-ui/src/hooks/useBlogs", () => {
  const actual = jest.requireActual("apps/user-ui/src/hooks/useBlogs");
  return {
    ...actual,
    useBlogById: () => ({ data: blogDouble, isLoading: false, error: null, refetch: jest.fn() }),
    useRecentPosts: () => ({ data: [] }),
    useToggleLike: () => ({ mutate: jest.fn(), isPending: false }),
    useMyBlogLike: () => ({ data: undefined }),
    useAddComment: () => ({ mutate: jest.fn(), isPending: false }),
    useUpdateComment: () => ({ mutate: jest.fn(), isPending: false }),
    useDeleteComment: () => ({ mutate: jest.fn(), isPending: false }),
    useReportComment: () => ({ mutate: jest.fn(), isPending: false }),
  };
});

import React from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import BlogDetailPage from "../../apps/user-ui/src/app/(routes)/blogs/[blogId]/page";

const http = axiosInstance as any;

const comment = (id: string) => ({
  id,
  content: `comment-body-${id}`,
  createdAt: "2026-12-01T10:00:00.000Z",
  user: { id: `user-${id}`, name: `Name ${id}`, avatar: { url: "https://img/a.webp" } },
  isDeleted: false,
  blogId: "a".repeat(24),
});

const pageOf = (page: number, hasMore: boolean) => ({
  data: Array.from({ length: 10 }, (_, i) => comment(`p${page}-${i}`)),
  page,
  limit: 10,
  hasMore,
  total: 40,
});

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(BlogDetailPage),
    ),
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  http.get.mockImplementation((url: string, config: any) => {
    if (url.endsWith("/comments")) {
      const page = config?.params?.page ?? 1;
      return Promise.resolve({ data: pageOf(page, true) });
    }
    return Promise.resolve({ data: { data: [] } });
  });
});

afterEach(cleanup);

it("asks the comments endpoint for the first page, not the whole post", async () => {
  renderPage();

  await waitFor(() => expect(http.get).toHaveBeenCalledWith(
    "/blogs/" + "a".repeat(24) + "/comments",
    { params: { page: 1 } },
  ));
});

it("counts the comments that exist, not the ones loaded", async () => {
  renderPage();

  await screen.findAllByText("comment-body-p1-0");

  // Ten rows are on the page; the heading says forty, which is the server's
  // filtered total. With comments.length it would have said ten.
  expect(screen.getAllByText(/40 Comments/).length).toBeGreaterThan(0);
});

it("loads the next page when Load more is pressed", async () => {
  renderPage();

  await screen.findAllByText("comment-body-p1-0");
  fireEvent.click(screen.getByRole("button", { name: /Load more comments/i }));

  await screen.findAllByText("comment-body-p2-0");
  expect(http.get).toHaveBeenCalledWith(
    "/blogs/" + "a".repeat(24) + "/comments",
    { params: { page: 2 } },
  );
  // The first page is still there: Load more appends, it does not replace.
  expect(screen.getAllByText("comment-body-p1-0").length).toBeGreaterThan(0);
});

it("offers no Load more when the server says there is no more", async () => {
  http.get.mockImplementation((url: string, config: any) => {
    if (url.endsWith("/comments")) {
      const page = config?.params?.page ?? 1;
      return Promise.resolve({ data: pageOf(page, false) });
    }
    return Promise.resolve({ data: { data: [] } });
  });

  renderPage();

  await screen.findAllByText("comment-body-p1-0");
  expect(screen.queryByRole("button", { name: /Load more comments/i })).toBeNull();
});
