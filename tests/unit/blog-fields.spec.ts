// Blog input: strings only, sane sizes; edits may leave fields out.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/imagekit", () => ({ imagekit: {} }));
import { checkBlogFields } from "../../apps/blog-service/src/controllers/blog";

it("accepts a normal blog", () => expect(checkBlogFields({ title: "T", content: "<p>x</p>", coverImage: "https://x/a.png" }, true)).toBeNull());
it("requires title and content on create", () => {
  expect(checkBlogFields({ content: "x" }, true)).toMatch(/required/);
  expect(checkBlogFields({ title: "T" }, true)).toMatch(/required/);
});
it("refuses objects, blanks and long values", () => {
  expect(checkBlogFields({ title: { a: 1 }, content: "x" }, true)).toMatch(/required/);
  expect(checkBlogFields({ title: "  ", content: "x" }, true)).toMatch(/required/);
  expect(checkBlogFields({ title: "x".repeat(201), content: "x" }, true)).toMatch(/too long/);
  expect(checkBlogFields({ title: "T", content: "x", coverImage: { u: 1 } }, true)).toMatch(/Cover/);
});
it("on edit, missing fields are fine but blanks are not", () => {
  expect(checkBlogFields({ title: "New" }, false)).toBeNull();
  expect(checkBlogFields({ content: " " }, false)).toMatch(/required/);
});
