/**
 * @jest-environment jsdom
 */
// The Sellers Management header count.
//
// The page asks get-all-sellers with no page or limit, so the endpoint answers
// with its first 20 sellers, and the header printed that row count as the total:
// an admin with 137 sellers read "2 sellers". The endpoint already sends
// meta.totalSellers, which the query dropped. The header now prints both.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axios from "axios";

// The page now writes through the shared axiosInstance, whose module calls
// axios.create at import time; the mock has to answer that too.
jest.mock("axios", () => {
  const instance = {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  };
  return {
    __esModule: true,
    default: {
      get: jest.fn(),
      post: jest.fn(),
      delete: jest.fn(),
      patch: jest.fn(),
      create: jest.fn(() => instance),
    },
  };
});

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import SellersPage from "../../apps/admin-ui/src/app/dashboard/withdraw/page";

const http = axios as any;

const renderPage = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(SellersPage)
    )
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the seller total the server sent, not the rows on the page", async () => {
  http.get.mockResolvedValue({
    data: {
      success: true,
      data: [
        {
          id: "s1",
          name: "Nile Crafts",
          email: "nile@example.com",
          createdAt: "2026-01-02T00:00:00Z",
        },
        {
          id: "s2",
          name: "Delta Weaves",
          email: "delta@example.com",
          createdAt: "2026-01-03T00:00:00Z",
        },
      ],
      meta: { totalSellers: 137, currentPage: 1, totalPages: 7 },
    },
  });

  renderPage();

  await waitFor(() =>
    expect(screen.getByText("2 of 137 sellers")).toBeTruthy()
  );
  // The old line claimed the page was the whole population.
  expect(screen.queryByText("2 sellers")).toBeNull();
});

it("prints no total when the server did not send one", async () => {
  http.get.mockResolvedValue({
    data: {
      success: true,
      data: [
        {
          id: "s1",
          name: "Nile Crafts",
          email: "nile@example.com",
          createdAt: "2026-01-02T00:00:00Z",
        },
      ],
    },
  });

  renderPage();

  await waitFor(() => expect(screen.getByText("1 shown")).toBeTruthy());
  expect(screen.queryByText("1 sellers")).toBeNull();
});
