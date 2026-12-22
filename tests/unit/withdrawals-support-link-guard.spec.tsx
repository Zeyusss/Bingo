/**
 * @jest-environment jsdom
 */
// The dead-end arm told a seller to contact support and gave them no way to do it. seller-ui has no
// support route of its own - the contact form is user-ui's - so the way out is a link built from
// `NEXT_PUBLIC_USER_UI_LINK`, the same variable the product links read, and it renders only when
// that variable is set. These cases hold both states, because "link only when set" is a comment
// until something reds when the guard goes.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { readFileSync } from "fs";
import { join } from "path";
import { supportLinkFor } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const PAGE = join(
  __dirname,
  "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx"
);

describe("the dead end's way out", () => {
  it("builds the link from the user-ui origin, and returns nothing when there is no origin", () => {
    expect(supportLinkFor("https://shop.example")).toBe("https://shop.example/contact");
    expect(supportLinkFor("https://shop.example/")).toBe("https://shop.example/contact");
    // Unset, empty and whitespace are the same answer: no link. A string built from nothing is
    // "undefined/contact", which is the 404 this arm was written to avoid.
    expect(supportLinkFor(undefined)).toBeNull();
    expect(supportLinkFor(null)).toBeNull();
    expect(supportLinkFor("")).toBeNull();
    expect(supportLinkFor("   ")).toBeNull();
  });

  it("renders the link only inside the guard, so an unset origin leaves the sentence and no anchor", () => {
    // The guard is the conditional itself: the anchor is inside `supportHref ? (...) : null`, and
    // the sentence above it is not. A reader can check this by deleting the guard, which reds this
    // case rather than leaving a broken link on a seller's screen.
    const source = readFileSync(PAGE, "utf8");
    const anchorAt = source.indexOf("href={supportHref}");
    expect(anchorAt).toBeGreaterThan(-1);
    const guardAt = source.lastIndexOf("supportHref ? (", anchorAt);
    expect(guardAt).toBeGreaterThan(-1);
    // Nothing between the guard and the anchor except the anchor's own opening tag.
    expect(source.slice(guardAt, anchorAt)).not.toMatch(/\bnull\b/);
    // And the words a seller reads when there is no link are still there.
    expect(source).toContain("Contact support and tell them");
  });
});
