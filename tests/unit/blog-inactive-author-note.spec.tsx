/**
 * @jest-environment jsdom
 */
// A blocked seller's articles stay published: readers come to this site, not to
// hers. So the article carries a status on its author instead of disappearing,
// and the status is a statement about her, not a warning about the article
// (row 354, the owner's ruling).
//
// The wording is not the same on both surfaces. On the detail page the name sits
// directly above the note, so "This seller" points at it. On a card the name is
// in a pill over the cover image and the note lands in the text column below the
// date and the title, so "This seller" has nothing beside it and reads as the
// first line of the excerpt. The card names her (the UI reviewer's read of the
// rendered grid).
import React from "react";
import { render, cleanup } from "@testing-library/react";
import SellerStatusNote, {
  SELLER_INACTIVE_NOTE,
  sellerInactiveNote,
} from "../../apps/user-ui/src/shared/components/seller-status-note";
import { BlogCard } from "../../apps/user-ui/src/app/(routes)/blogs/page";

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: any) =>
    React.createElement("img", { src: props.src, alt: props.alt }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: (props: any) =>
    React.createElement("a", { href: props.href }, props.children),
}));

afterEach(cleanup);

const EXCERPT = "A glaze that survives the dishwasher and the winter light.";

const blog = (author: { name?: string; isBlocked?: boolean }) =>
  ({
    id: "b1",
    title: "Winter light",
    content: EXCERPT,
    coverImage: null,
    author: { id: "s1", ...author },
    status: "Accepted",
    createdAt: "2026-11-20T10:00:00.000Z",
    updatedAt: "2026-11-20T10:00:00.000Z",
    comments: [],
    likes: [],
    _count: { likes: 0, comments: 0 },
    isDeleted: false,
  } as any);

it("says the seller is no longer active when she is blocked", () => {
  const { container } = render(<SellerStatusNote isBlocked />);
  expect(container.textContent).toBe("This seller is no longer active on Bingo.");
});

it("says nothing about a seller who is still active", () => {
  const { container } = render(<SellerStatusNote isBlocked={false} />);
  expect(container.textContent).toBe("");
});

it("says nothing when the field is absent, so an older payload is silent", () => {
  const { container } = render(<SellerStatusNote />);
  expect(container.textContent).toBe("");
});

it("names the seller when the note has to stand away from her name", () => {
  expect(sellerInactiveNote("Nour Hassan")).toBe(
    "Nour Hassan is no longer active on Bingo."
  );
});

it("falls back to this seller when there is no usable name", () => {
  expect(sellerInactiveNote("   ")).toBe(SELLER_INACTIVE_NOTE);
  expect(sellerInactiveNote(undefined)).toBe(SELLER_INACTIVE_NOTE);
});

it("names the blocked author on the card, below the title and above the excerpt", () => {
  const { container } = render(<BlogCard blog={blog({ name: "Nour Hassan", isBlocked: true })} />);
  const text = container.textContent ?? "";

  expect(text).toContain("Nour Hassan is no longer active on Bingo.");
  // "This seller" has nothing to point at in the card's text column, so the
  // generic sentence must not be the one that ships there.
  expect(text).not.toContain(SELLER_INACTIVE_NOTE);

  const title = text.indexOf("Winter light");
  const note = text.indexOf("Nour Hassan is no longer active");
  const excerpt = text.indexOf(EXCERPT);
  expect(title).toBeGreaterThanOrEqual(0);
  expect(note).toBeGreaterThan(title);
  expect(excerpt).toBeGreaterThan(note);
});

it("leaves the card clean when the seller is still active", () => {
  const { container } = render(<BlogCard blog={blog({ name: "Nour Hassan", isBlocked: false })} />);
  expect(container.textContent ?? "").not.toContain("no longer active");
});

it("never puts the word blocked in front of a buyer", () => {
  // The owner's wording: a status, not an announcement that she was banned.
  for (const sentence of [SELLER_INACTIVE_NOTE, sellerInactiveNote("Nour Hassan")]) {
    expect(sentence.toLowerCase()).not.toContain("block");
    expect(sentence.toLowerCase()).not.toContain("ban");
  }
  expect(SELLER_INACTIVE_NOTE).toBe("This seller is no longer active on Bingo.");
});
