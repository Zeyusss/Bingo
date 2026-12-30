/**
 * @jest-environment jsdom
 */
// The picker listed rows of identical shape, and which of them can take money today was visible
// only one at a time: select a row, read the amber lines under the field, select the next. On a
// list where the masks match as well - a rail that masks whole, or rows saved before the last
// four were recorded - the options read as the same words, so the seller could not tell which
// row was which before choosing it.
//
// So this walks the rendered select. Two facts: on a mixed list the payable rows are a group of
// their own, ahead of the ones that cannot be paid yet; and two rows whose identity matches are
// told apart in the option text, because a label nobody can distinguish is a label that hides
// the choice rather than offering it.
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

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// Three rows of one rail with one mask between them, which is what a rail that masks whole (or a
// row saved before the last four were kept) produces. One is payable, one is inside its cooling
// window, one has an account name nobody has checked.
const row = (id: string, holder: string, extra: Record<string, unknown>) => ({
  id,
  type: "instant_bank",
  masked: "••••••••••••",
  holderName: holder,
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
  ...extra,
});

const soon = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

const serve = (destinations: unknown[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await screen.findByPlaceholderText("0.00");
  // The picker's options come from the second read, which lands a tick after the amount field.
  await waitFor(() => expect(screen.getByRole("combobox")).toBeTruthy());
};

const groups = (select: HTMLSelectElement) =>
  Array.from(select.querySelectorAll("optgroup")).map((group) => ({
    label: group.getAttribute("label"),
    values: Array.from(group.querySelectorAll("option")).map((option) => option.value),
  }));

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the destination picker on a mixed list", () => {
  it("puts the rows that can be paid today in a group ahead of the ones that cannot", async () => {
    serve([
      row("blocked-cooling", "Cooling Seller", { payableAfter: soon() }),
      row("payable", "Payable Seller", {}),
      row("blocked-unchecked", "Unchecked Seller", { verifiedStatus: "unverified" }),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const found = groups(select);
    expect(found.map((group) => group.label)).toEqual(["Can be paid now", "Cannot be paid yet"]);
    expect(found[0].values).toEqual(["payable"]);
    // The two that cannot be paid yet, both of them, and nothing dropped from the list: a row the
    // picker hides is a destination the seller cannot see is theirs.
    expect(found[1].values.sort()).toEqual(["blocked-cooling", "blocked-unchecked"]);
  });

  it("tells apart two rows whose rail and mask read the same", async () => {
    serve([
      row("payable", "Payable Seller", {}),
      row("blocked-cooling", "Cooling Seller", { payableAfter: soon() }),
      row("blocked-unchecked", "Unchecked Seller", { verifiedStatus: "unverified" }),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    expect(labels.length).toBe(3);
    expect(new Set(labels).size).toBe(3);
    expect(labels.join(" | ")).toContain("Payable Seller");
  });

  it("leaves a list where every row can be paid as one plain list", async () => {
    serve([row("a", "A Seller", {}), row("b", "B Seller", {})]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    // No headings to read when there is nothing to separate.
    expect(groups(select)).toEqual([]);
    expect(Array.from(select.querySelectorAll("option")).map((option) => option.value)).toEqual([
      "a",
      "b",
    ]);
    // The account names are still there, and that is deliberate rather than an oversight: these
    // two masks are identical, so without the name the options read as the same words whether or
    // not the list is mixed. Grouping answers "which of these can be paid"; the name answers
    // "which of these is this", and only one of those questions depends on the list being mixed.
    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    expect(new Set(labels).size).toBe(2);
  });
});

describe("a destination the seller named", () => {
  it("reads as its name, so two rows sharing rail, mask and account name are still two choices", async () => {
    // The shape the account-name suffix ran out at: rows of one rail with one mask between them
    // and one account name on all of them, which read as the same words however many there were -
    // three cloned fixtures read "Vodafone Cash · •••• 2222 · Zeyad Mohamed" and a seller picked
    // one without knowing which. The name the seller gives a destination when they save it is on
    // the row already (the endpoint sends `label`), so a named destination reads as its name and
    // the mask that confirms the account, and only a row nobody named falls back to the rail.
    serve([
      row("rent", "Zeyad Mohamed", { label: "Shop rent" }),
      row("workshop", "Zeyad Mohamed", { label: "Workshop" }),
      row("unnamed", "Zeyad Mohamed", {}),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    expect(labels.length).toBe(3);
    expect(new Set(labels).size).toBe(3);
    expect(labels).toContain("Shop rent · ••••••••••••");
    expect(labels).toContain("Workshop · ••••••••••••");
    // A blank name is not a name: the unnamed row keeps the rail-and-mask wording it had, and it
    // needs no account-name suffix here because its identity no longer collides with anything.
    expect(labels).toContain("Instant bank transfer · ••••••••••••");
  });
});

describe("a name longer than the box", () => {
  it("cuts the name and keeps the mask, because the mask is what says which account it is", async () => {
    // Nothing bounds what a seller types: the form has no maxLength, the refusal only rejects an
    // empty name, and the column has no length. This select cannot wrap, so a long name would push
    // the mask off the end of the line - and the mask is the part that confirms the account.
    serve([
      row("long", "Zeyad Mohamed", { label: "The shop rent account for the workshop", masked: "\u2022\u2022\u2022\u2022 5678" }),
      row("short", "Zeyad Mohamed", { label: "Shop rent", masked: "\u2022\u2022\u2022\u2022 5678" }),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    const long = labels.find((label) => label.startsWith("The shop rent"))!;
    const namePart = long.split(" \u00b7 ")[0];
    expect(namePart.length).toBe(20);
    expect(namePart.endsWith("\u2026")).toBe(true);
    // The mask survives the cut, which is the point of cutting the name rather than the line.
    expect(long).toContain("\u2022\u2022\u2022\u2022 5678");
    expect(labels).toContain("Shop rent \u00b7 \u2022\u2022\u2022\u2022 5678");
  });
});

  it("still tells two names apart when they truncate to the same characters", async () => {
    // The cut can make two different names identical - a name is a sentence, and two of them can
    // share their first 21 characters. The account-name suffix is what catches that, and it has to
    // survive the cut rather than be assumed to: this is the one place the two rules meet.
    serve([
      row("alpha", "Zeyad Mohamed", { label: "Workshop account alpha two", masked: "\u2022\u2022\u2022\u2022 5678" }),
      row("bravo", "Mona Hassan", { label: "Workshop account alpha one", masked: "\u2022\u2022\u2022\u2022 5678" }),
    ]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const labels = Array.from(select.querySelectorAll("option")).map((option) =>
      String(option.textContent ?? "").trim(),
    );
    // Both names are cut to the same 22 characters, so the identity alone no longer separates
    // them - the account name does, exactly as it did before this cut.
    // Both names fit to the same twenty characters, so the identity alone no longer separates
    // them - the account name does, and it costs so much of the box that what is left is not a
    // name: the row reads as its mask and the account name rather than as a stub.
    expect(labels.every((label) => !label.includes("Workshop"))).toBe(true);
    expect(labels.every((label) => label.includes("\u2022\u2022\u2022\u2022 5678"))).toBe(true);
    expect(labels.length).toBe(2);
    expect(new Set(labels).size).toBe(2);
    expect(labels.join(" | ")).toContain("Zeyad Mohamed");
    expect(labels.join(" | ")).toContain("Mona Hassan");
  });

describe("the box the picker is drawn in", () => {
  // The budget used to be a constant taken at the narrowest width - 270 at 360 - and applied at
  // every width, so at 1280 the name was cut to twenty characters in an 878px box with 648px free.
  // These cases pin the two halves of the fix: the fit follows the box, and the twin comparison
  // reads the same value the label was built from.
  const withBoxWidth = (width: number) => {
    const spy = jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width,
      height: 40,
      top: 0,
      left: 0,
      bottom: 40,
      right: width,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    return () => spy.mockRestore();
  };

  it("fits the name to the box it is drawn in, not to the narrowest width", async () => {
    // A 38-character name fits an 878px box with room to spare and does not fit the 270px one, so
    // the same row reads differently at the two widths - which is the whole defect.
    const restore = withBoxWidth(878);
    try {
      serve([row("wide", "Zeyad Mohamed", { label: "The shop rent account for the workshop" })]);
      await renderPage();
      const labels = Array.from(screen.getByRole("combobox").querySelectorAll("option")).map((option) =>
        String(option.textContent ?? "").trim(),
      );
      const wide = labels.find((label) => label.includes("The shop rent"))!;
      expect(wide).toContain("The shop rent account for the workshop");
      expect(wide).not.toContain("\u2026");
    } finally {
      restore();
    }
  });

  it("keeps the pre-measurement budget when the box reports no width", async () => {
    // The first HTML is prerendered with no layout, and jsdom is the same shape: a box that
    // measures 0 keeps the initial value rather than fitting the name to a negative room.
    const restore = withBoxWidth(0);
    try {
      serve([
        row("narrow", "Zeyad Mohamed", {
          label: "The shop rent account for the workshop",
          masked: "\u2022\u2022\u2022\u2022 5678",
        }),
      ]);
      await renderPage();
      const labels = Array.from(screen.getByRole("combobox").querySelectorAll("option")).map((option) =>
        String(option.textContent ?? "").trim(),
      );
      const fitted = labels.find((label) => label.includes("The shop rent"))!;
      expect(fitted.split(" \u00b7 ")[0].length).toBe(20);
      expect(fitted).toContain("\u2022\u2022\u2022\u2022 5678");
    } finally {
      restore();
    }
  });

  it("compares twins on the same fitted string the seller is shown, at whatever width that is", async () => {
    // Two names sharing a hundred characters collide at 878 as surely as two sharing twenty collide
    // at 270, and the account name is what separates them. A comparison left on the constant would
    // cut one side to twenty characters, match nothing, and print two identical lines in a box wide
    // enough to have told them apart.
    const shared = `Workshop account alpha ${"x".repeat(80)}`;
    const restore = withBoxWidth(878);
    try {
      serve([
        row("alpha", "Zeyad Mohamed", { label: `${shared} two`, masked: "\u2022\u2022\u2022\u2022 5678" }),
        row("bravo", "Mona Hassan", { label: `${shared} one`, masked: "\u2022\u2022\u2022\u2022 5678" }),
      ]);
      await renderPage();
      const labels = Array.from(screen.getByRole("combobox").querySelectorAll("option")).map((option) =>
        String(option.textContent ?? "").trim(),
      );
      expect(labels.length).toBe(2);
      expect(new Set(labels).size).toBe(2);
      expect(labels.join(" | ")).toContain("Zeyad Mohamed");
      expect(labels.join(" | ")).toContain("Mona Hassan");
      expect(labels.every((label) => label.includes("\u2022\u2022\u2022\u2022 5678"))).toBe(true);
    } finally {
      restore();
    }
  });

  it("drops the name rather than a stub when the box is too narrow for one, so the mask survives", async () => {
    // The suffix is appended after the cut and never fitted against it, so the one way this line can
    // push the mask out of the box is a box too narrow for the name plus the mask. 120px is below
    // the 143 that six characters need beside the 84px mask and the 8px slack.
    const restore = withBoxWidth(120);
    try {
      serve([row("tiny", "Zeyad Mohamed", { label: "Shop rent", masked: "\u2022\u2022\u2022\u2022 5678" })]);
      await renderPage();
      const labels = Array.from(screen.getByRole("combobox").querySelectorAll("option")).map((option) =>
        String(option.textContent ?? "").trim(),
      );
      expect(labels).toContain("\u2022\u2022\u2022\u2022 5678");
      expect(labels.some((label) => label.startsWith("Shop"))).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("one name for one row", () => {
  it("names the destination the same way in the picker and in every archive control on the card", async () => {
    // The archive control read the rail while the picker read the seller's name, so one row was
    // named two ways, one above the other: "Shop rent and utilities for the Maadi branch" above,
    // "Archive Etisalat Cash · •••• 5432" below. The rail is not lost by the change - it is named
    // in the archive confirmation, one click in, which is where the precision matters.
    serve([row("rent", "Zeyad Mohamed", { label: "Shop rent" })]);
    await renderPage();
    const select = screen.getByRole("combobox") as HTMLSelectElement;

    const option = Array.from(select.querySelectorAll("option"))
      .map((node) => String(node.textContent ?? "").trim())
      .find((text) => text.startsWith("Shop rent"))!;
    expect(option).toBe("Shop rent · ••••••••••••");

    const archives = screen.getAllByRole("button", { name: /^Archive / });
    expect(archives.length).toBeGreaterThan(0);
    for (const archive of archives) {
      expect(String(archive.textContent ?? "").trim()).toBe(`Archive ${option}`);
    }
  });
});

describe("the confirmation panel", () => {
  it("answers a question that contains every word of the control that commits it", async () => {
    // The seam this case exists for: for a named row the trigger and the question carried the
    // seller's name while the committing button carried the rail, so the seller agreed to
    // "Shop rent · •••• 5678" and pressed "Archive Instant bank transfer". The trigger cannot
    // catch it - the trigger and the option come from the same function - so this opens the panel
    // and reads the two strings that sit side by side in it.
    serve([row("rent", "Zeyad Mohamed", { label: "Shop rent" })]);
    await renderPage();

    fireEvent.click(screen.getAllByRole("button", { name: /^Archive / })[0]);

    const question = screen.getByText(/This can't be undone/).textContent ?? "";
    const commit = screen.getByRole("button", { name: /^Archive / }).textContent ?? "";

    expect(question).toContain("Shop rent");
    // The rule: every word on the committing control appears verbatim in the question above it.
    expect(question).toContain(commit.trim());
  });
});
