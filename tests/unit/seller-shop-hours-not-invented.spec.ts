// Opening hours nobody entered, shown to buyers as if somebody had.
//
// Row 946. Two sites invented hours with different punctuation:
// apps/seller-ui/src/app/page.tsx rendered
// shop.opening_hours || "Mon - Sat: 9 AM - 6 PM", and
// apps/user-ui/src/shared/modules/seller/seller-profile.tsx:313 rendered
// shop?.opening_hours || "Mon-Sat : 9 AM - 6 PM". So the seller's own shop page
// and the buyer's view of the same shop disagreed with each other as well as
// with reality. Rendered at 1280 on a shop with no hours, the seller-side line
// sat between "0 Followers" and the address.
//
// Why the fallback was reachable at all: every writer treats hours as required -
// create-shop.tsx validates them, signup writes them (auth-service
// controllers/auth/seller.ts), edit-profile writes them again - but the column
// is nullable (prisma/schema.prisma opening_hours String?). The default therefore
// fires only on a row that predates or skipped those writers, which is why it
// survived review.
//
// Both sites now render the row only when the shop has hours. Nothing is
// substituted, and the schema is not touched: making the column non-nullable is
// a backfill and somebody's decision, not a copy fix.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");
const SELLER_SHOP = "apps/seller-ui/src/app/page.tsx";
const BUYER_PROFILE = "apps/user-ui/src/shared/modules/seller/seller-profile.tsx";
const SCHEMA = "prisma/schema.prisma";

describe("neither shop page invents opening hours", () => {
  it("drops the seller-side default", () => {
    const page = read(SELLER_SHOP);
    expect(page).not.toMatch(/Mon - Sat: 9 AM - 6 PM/);
    const at = page.indexOf("opening_hours");
    expect(at).toBeGreaterThan(-1);
    expect(page.slice(Math.max(0, at - 300), at + 60)).toMatch(/opening_hours &&/);
  });

  it("drops the buyer-side default, which used different punctuation", () => {
    const profile = read(BUYER_PROFILE);
    expect(profile).not.toMatch(/Mon-Sat : 9 AM - 6 PM/);
    expect(profile).not.toMatch(/Mon - Sat: 9 AM - 6 PM/);
    const at = profile.indexOf("opening_hours");
    expect(at).toBeGreaterThan(-1);
    expect(profile.slice(Math.max(0, at - 300), at + 60)).toMatch(/opening_hours &&/);
  });

  it("leaves the column nullable, since a backfill is not a copy fix", () => {
    expect(read(SCHEMA)).toMatch(/opening_hours String\?/);
  });
});
