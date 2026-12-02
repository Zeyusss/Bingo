// Shop slugs: the short name used in a storefront URL, e.g. /s/nile-crafts

const RESERVED = new Set([
  "admin", "api", "login", "signup", "shops", "shop", "cart", "checkout",
  "products", "product", "profile", "orders", "order", "search", "s",
]);

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const slugify = (input: string): string =>
  input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");

export const isValidSlug = (slug: string): boolean =>
  slug.length >= 3 &&
  slug.length <= 40 &&
  SLUG_PATTERN.test(slug) &&
  !RESERVED.has(slug);

type SlugLookup = {
  shops: {
    findFirst: (args: { where: { slug: string } ; select: { id: true } }) => Promise<{ id: string } | null>;
  };
};

// Arabic-only names have nothing left after slugify, so fall back to "shop".
// A numeric suffix is added until the slug is free.
export const generateUniqueSlug = async (
  db: SlugLookup,
  name: string,
): Promise<string> => {
  let base = slugify(name);
  if (base.length < 3 || RESERVED.has(base)) base = "shop";
  let candidate = base;
  for (let i = 2; i < 1000; i++) {
    const taken = await db.shops.findFirst({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!taken) return candidate;
    candidate = `${base}-${i}`;
  }
  return `${base}-${Date.now().toString(36)}`;
};
