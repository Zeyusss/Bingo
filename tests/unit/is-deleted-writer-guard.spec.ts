// The write side of the optional-isDeleted class.
//
// `products.isDeleted` and `shops.isDeleted` are optional Booleans, so a document can exist
// without the column and every `{ isDeleted: false }` filter skips it. The read side is closed
// (`packages/libs/mongo/unset.ts` defines `notDeletedOptional` for exactly these two models, and
// the optional-column gate's arm 1 is zero). This file pins the write side: the client refuses a
// create that does not name the field, and the two creates that exist name it.
import fs from "fs";
import path from "path";

const { stripComments } = require("../../scripts/lib/strip-comments");

const ROOT = path.resolve(__dirname, "../..");

describe("a create on an optional-isDeleted collection names the column", () => {
  const guard = require("../../packages/libs/prisma/is-deleted-writer-guard");

  it("refuses a create that does not write the field, and names the field and both collections", () => {
    expect(() => guard.assertDeletionFlagIsWritten("products", { title: "a product" })).toThrow(
      guard.DeletionFlagNotWrittenError,
    );
    let message = "";
    try {
      guard.assertDeletionFlagIsWritten("shops", { name: "a shop" });
    } catch (error: any) {
      message = String(error?.message ?? "");
    }
    // A refusal a caller can read: the field, the two collections, and what to do.
    expect(message).toMatch(/isDeleted/);
    expect(message).toMatch(/products and shops/);
    expect(message).toMatch(/Write isDeleted: false/);
    expect(message).not.toMatch(/invalid input/i);
  });

  it("refuses null as well, because null is an absent row spelled out", () => {
    expect(() =>
      guard.assertDeletionFlagIsWritten("products", { title: "a product", isDeleted: null }),
    ).toThrow(guard.DeletionFlagNotWrittenError);
  });

  it("allows a create that says false, and one that says true", () => {
    expect(() =>
      guard.assertDeletionFlagIsWritten("products", { title: "a product", isDeleted: false }),
    ).not.toThrow();
    expect(() =>
      guard.assertDeletionFlagIsWritten("shops", { name: "a shop", isDeleted: true }),
    ).not.toThrow();
  });

  it("covers both collections and only those, through the extension the client registers", () => {
    const extension = guard.isDeletedWriterGuard;
    expect(Object.keys(extension.query).sort()).toEqual(["products", "shops"]);
    for (const model of ["products", "shops"]) {
      expect(typeof extension.query[model].create).toBe("function");
    }
  });

  it("stops the write before it reaches the client, and lets a named one through", async () => {
    const extension = guard.isDeletedWriterGuard;
    const through = jest.fn(async (args: any) => ({ created: args.data.title ?? args.data.name }));

    await expect(
      extension.query.products.create({ args: { data: { title: "a product" } }, query: through }),
    ).rejects.toBeInstanceOf(guard.DeletionFlagNotWrittenError);
    expect(through).not.toHaveBeenCalled();

    await expect(
      extension.query.shops.create({
        args: { data: { name: "a shop", isDeleted: false } },
        query: through,
      }),
    ).resolves.toEqual({ created: "a shop" });
    expect(through).toHaveBeenCalledTimes(1);
  });

  // The wiring, not the rule: a guard the client never registers refuses nothing, and every
  // spec in this repo mocks `@packages/libs/prisma`, so this is the only place the real module
  // is read.
  it("is registered on the client the app imports", () => {
    jest.isolateModules(() => {
      const extendsSpy = jest.fn((extension: any) => ({ extended: extension }));
      jest.doMock("@prisma/client", () => ({
        PrismaClient: jest.fn().mockImplementation(() => ({ $extends: extendsSpy })),
      }));
      const client = require("../../packages/libs/prisma/index").default;
      expect(extendsSpy).toHaveBeenCalledTimes(1);
      const registered = extendsSpy.mock.calls[0][0];
      expect(registered.name).toBe("is-deleted-writer-guard");
      expect(Object.keys(registered.query).sort()).toEqual(["products", "shops"]);
      expect(client).toEqual({ extended: registered });
      jest.dontMock("@prisma/client");
    });
  });
});

// The mutation the guard exists for: delete `isDeleted: false` from a create and the guard
// fires. Asserted at the call site, because that is where the field would be deleted from.
describe("the creates that exist name the column", () => {
  /**
   * The source between `marker` and the brace that closes its argument object, with comments
   * blanked out first.
   *
   * Stripping is not tidiness, it is what makes the case able to fail. The comment this cut added
   * above the field quotes `{ isDeleted: false }`, so a slice that kept prose matched the regex
   * after the field was deleted from the create and the suite stayed green - a case blind to its
   * own subject, which is the same family as a count guard reading a comment as a write. The tree
   * already had the reader for this (`scripts/lib/strip-comments`, which keeps length and line
   * numbers), so the fix protects every future case of the shape rather than this one instance.
   */
  const callBody = (file: string, marker: string) => {
    const source = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const start = source.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = source.indexOf("{", start); i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    throw new Error(`${marker} in ${file} has no closing brace`);
  };

  it("matches code, not the comment above the field that quotes it", () => {
    // The trap, pinned directly: the slice carries a comment naming `{ isDeleted: false }`, and a
    // reader that kept prose would satisfy the assertion below without the field being written.
    const body = callBody(
      "apps/product-service/src/controllers/product/products.ts",
      "prisma.products.create({",
    );
    expect(body).not.toMatch(/\/\//);
    expect(body).not.toMatch(/is an optional Boolean/);
    expect(body).toMatch(/isDeleted:\s*false/);
  });

  it("names it on the product create", () => {
    const body = callBody(
      "apps/product-service/src/controllers/product/products.ts",
      "prisma.products.create({",
    );
    expect(body).toMatch(/isDeleted:\s*false/);
  });

  it("names it on the shop create, including the slug-retry create that shares the data", () => {
    const body = callBody(
      "apps/auth-service/src/controllers/auth/seller.ts",
      "const shopData: any = {",
    );
    expect(body).toMatch(/isDeleted:\s*false/);
    const creates = fs
      .readFileSync(path.join(ROOT, "apps/auth-service/src/controllers/auth/seller.ts"), "utf8")
      .match(/prisma\.shops\.create\(\{\s*data: shopData,?\s*\}\)/g);
    // Both the first create and the retry pass `shopData`, so one field covers both; this
    // fails if a later edit gives one of them its own literal data.
    expect(creates?.length).toBe(2);
  });
});
