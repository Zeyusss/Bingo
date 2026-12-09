/**
 * @jest-environment jsdom
 */
// Row 1157: a failed image upload in the blog editor ended at console.error, so
// the toolbar spinner stopped and nothing was inserted. The author could not
// tell a rejected picture from a mis-click, and there was nothing on the page to
// read. The failure is now shown next to the editor.
//
// This drives the real component's file input with a real File, makes the upload
// reject, and asks the page for an alert. On the code before the fix there is no
// alert: the only trace is the console line, which this spec also mocks away.
import React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

jest.mock("packages/utils/convertToWebP", () => ({
  convertToWebP: jest.fn(async () => "data:image/webp;base64,AAAA"),
}));

jest.mock("../../apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

import axiosInstance from "../../apps/seller-ui/src/utils/axiosInstance";
import RichTextEditor from "../../apps/seller-ui/src/shared/components/RichTextEditor";

const post = axiosInstance.post as jest.Mock;

afterEach(cleanup);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

const uploadOne = (container: HTMLElement) => {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  expect(input).toBeTruthy();
  const file = new File(["not really a picture"], "shop-front.png", { type: "image/png" });
  fireEvent.change(input, { target: { files: [file] } });
};

it("tells the author when an image could not be uploaded", async () => {
  post.mockRejectedValue(new Error("413 Payload Too Large"));
  const { container } = render(<RichTextEditor value="" onChange={() => {}} />);

  uploadOne(container);

  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toMatch(/could not be uploaded/i);
  });
});

it("tells the author when the server refuses the image without throwing", async () => {
  post.mockResolvedValue({ data: { success: false, message: "Unsupported format" } });
  const { container } = render(<RichTextEditor value="" onChange={() => {}} />);

  uploadOne(container);

  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toMatch(/could not be uploaded/i);
  });
});
