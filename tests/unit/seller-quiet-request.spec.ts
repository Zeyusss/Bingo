// Row 1860: the seller's request layer had no way for a page to own its own failure.
//
// The buyer's and the admin's clients can both be told to stay out of a route's error
// handling; the seller's could not, so a page with something specific to say - "Could not
// delete the product" - lost it on every 5xx and 429. The interceptor toasted a vaguer
// sentence and marked the answer, and `errorToastText` answers null once an answer is
// marked, so the page's own line was never shown.
//
// This drives the real response interceptor, the same way the refresh spec does: the
// request config carries the flag, and what is asserted is whether a toast was pushed and
// whether the page still has a sentence left to say.
const mockToast = { error: jest.fn(), loading: jest.fn(), success: jest.fn() };
jest.mock("react-hot-toast", () => ({ toast: mockToast }));

import sellerClient, { setToastFunction } from "../../apps/seller-ui/src/utils/axiosInstance";
import { errorToastText } from "../../apps/seller-ui/src/utils/error-toast";

// axios types the response handler as optional; this client registers one, and driving it
// is the point of the spec - the same shape the refresh spec uses.
const rejected: (error: any) => Promise<unknown> = (sellerClient as any).interceptors.response
  .handlers[0].rejected;

const answer = (status: number, options: { quiet?: boolean; message?: string } = {}) => {
  const error: any = new Error(String(status));
  error.config = {
    url: "/product/api/delete-product/p1",
    method: "delete",
    headers: {},
    metadata: {},
    ...(options.quiet ? { quiet: true } : {}),
  };
  error.response = {
    status,
    data: { message: options.message ?? "Internal Server Error" },
    headers: {},
  };
  return error;
};

const shown: string[] = [];

beforeEach(() => {
  jest.restoreAllMocks();
  mockToast.error.mockClear();
  shown.length = 0;
  setToastFunction((message: string) => shown.push(message));
});

describe("a quiet request", () => {
  it("says nothing on a 5xx, and leaves the page's own sentence standing", async () => {
    const error = answer(500, { quiet: true });

    await expect(rejected(error)).rejects.toBe(error);

    expect(shown).toEqual([]);
    // Not marked, which is the half that matters: the marker is what made the page's
    // "Could not delete the product" unreachable.
    expect((error as any).__sellerToastShown).toBeUndefined();
    expect(errorToastText(error, "Could not delete the product")).toBe("Could not delete the product");
  });

  // A 429 used to toast even for a quiet request, on the argument that the remedy line helps.
  // That held while the page that raised it had nothing to say; the withdrawals screen does, and
  // three refused reads stacked three toasts over its own panel. The remedy still belongs to a
  // request nobody claimed, which is what these two cases now drive - the quiet half moved to
  // seller-429-quiet-load-toasts.spec.ts.
  it("still shows the remedy on a 429 nobody claimed and that carries no sentence", async () => {
    const error = answer(429, { message: "" });

    await expect(rejected(error)).rejects.toBe(error);

    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("Please wait");
    expect((error as any).__sellerToastShown).toBe(true);
    // One sentence: the page's own line stays off the screen beside it.
    expect(errorToastText(error, "Could not delete the product")).toBeNull();
  });

  it("shows the route's own sentence on a 429 nobody claimed that wrote one", async () => {
    const error = answer(429, {
      message: "You have tried to withdraw ten times this hour. Wait an hour before trying again.",
    });

    await expect(rejected(error)).rejects.toBe(error);

    expect(shown).toEqual([
      "You have tried to withdraw ten times this hour. Wait an hour before trying again.",
    ]);
    expect(errorToastText(error, "Could not delete the product")).toBeNull();
  });
});

describe("a request nobody claimed", () => {
  it("still gets the shared 5xx line, and the page stays quiet so it is said once", async () => {
    const error = answer(500);

    await expect(rejected(error)).rejects.toBe(error);

    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("The server had a problem with that request");
    expect((error as any).__sellerToastShown).toBe(true);
    // One answer, one sentence: the page finds the answer already marked.
    expect(errorToastText(error, "Could not delete the product")).toBeNull();
  });
});

// The flag has to travel: the page asks for it, the queue's options carry it, and the
// interceptor reads it off the request. Any of the three missing and the page's line is
// lost again with the suite green.
describe("the flag travels from the page to the interceptor", () => {
  const read = (p: string) =>
    require("fs").readFileSync(require("path").join(__dirname, "../../apps/seller-ui/src/utils", p), "utf8");

  it("is one of the queue's options and is put on the request", () => {
    const manager = read("requestManager.ts");
    expect(manager).toContain("quiet?: boolean");
    expect(manager).toMatch(/options\.quiet \? \{ quiet: true \}/);
  });

  it("is read off the request config, and gates the rate-limit branch too", () => {
    const client = read("axiosInstance.tsx");
    expect(client).toContain("const quiet = Boolean((originalRequest as any)?.quiet);");
    expect(client).toContain("status >= 500 && showToast && !quiet");
    // The rate-limit branch reads it too. It used to stay open on the argument that the remedy
    // line helps; on a page that states the reason and the countdown itself, the pair is noise
    // over the answer. A 429 nobody claimed still gets the remedy, held above.
    expect(client).toMatch(/if \(showToast && !quiet\)/);
  });

  it("is asked for by the all-products page on every write it owns", () => {
    const page = require("fs").readFileSync(
      require("path").join(
        __dirname,
        "../../apps/seller-ui/src/app/(routes)/dashboard/all-products/page.tsx",
      ),
      "utf8",
    );
    // Delete, restore and both halves of an edit: four calls, each with its own sentence
    // in this page's onError, and each one passing the flag as a request option rather
    // than as an axios key the manager would drop.
    expect(page.match(/requestOptions: \{ quiet: true \}/g) ?? []).toHaveLength(4);
    expect(page).not.toMatch(/\{ quiet: true \} as any/);
  });
});
