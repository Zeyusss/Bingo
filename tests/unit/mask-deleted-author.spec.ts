// A deleted account must not be named on a public page: reviews and blog
// comments keep their content and lose the name.
import {
  DELETED_AUTHOR_NAME,
  maskDeletedAuthor,
  maskDeletedAuthors,
} from "../../packages/utils/mask-deleted-author";

describe("maskDeletedAuthor", () => {
  it("renames a deleted author and drops their avatar", () => {
    const row = {
      id: "review-1",
      content: "Great mug",
      user: { id: "u1", name: "Zeyad", avatar: "https://ik.example/a.webp", isDeleted: true },
    };

    expect(maskDeletedAuthor(row)).toEqual({
      id: "review-1",
      content: "Great mug",
      user: { id: "u1", name: DELETED_AUTHOR_NAME, avatar: null, isDeleted: true },
    });
  });

  it("leaves a live author exactly as they are", () => {
    const row = { id: "c1", user: { id: "u2", name: "Mona", isDeleted: false } };
    expect(maskDeletedAuthor(row)).toEqual(row);
  });

  it("survives a row with no user at all", () => {
    const row = { id: "c2", user: null };
    expect(maskDeletedAuthor(row)).toEqual(row);
  });

  it("masks a list without touching the live authors in it", () => {
    const rows = [
      { id: "a", user: { name: "One", isDeleted: false } },
      { id: "b", user: { name: "Two", isDeleted: true } },
    ];

    const masked = maskDeletedAuthors(rows);

    expect(masked[0].user.name).toBe("One");
    expect(masked[1].user.name).toBe(DELETED_AUTHOR_NAME);
  });
});
