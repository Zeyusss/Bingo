/**
 * @jest-environment jsdom
 */
// The seller sidebar's Logout is a control, not a decorated div.
//
// Measured on the live stack: every anchor in the rail took focus in a tab sweep and Logout never
// did, because it was a `div` with an `onClick` - no href, no role, no tabindex, no key handler. A
// screen reader was not told it was a control at all.
//
// jsdom does not implement a button's keyboard activation, and this card must not depend on a
// keydown handler of its own - that would be a div that learned a trick, not a button. So the two
// key cases below run against a stub that applies the browser's own contract to the element: Enter
// fires the click on keydown, Space fires it on keyup, and **only a native button gets either**,
// which is the property being pinned. The handler is a jest.fn, so nothing navigates and no session
// is touched.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import SidebarItem from "../../apps/seller-ui/src/shared/components/sidebar/sidebar.item";

const icon = <svg aria-hidden="true" data-testid="icon" />;

/**
 * What a browser does when a key is pressed on a focused element.
 *
 * A real browser gives this to a native button and to nothing else: a div with an onClick receives
 * the key events and does nothing with them. The stub refuses a non-button for that reason, so the
 * cases fail on the markup this defect was, rather than passing because the test pressed the button
 * itself.
 */
const pressKey = (element: HTMLElement, key: "Enter" | " ") => {
  if (element.tagName !== "BUTTON") {
    throw new Error(`a ${element.tagName} gets no keyboard activation: only a native button does`);
  }
  const down = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  element.dispatchEvent(down);
  const up = new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true });
  element.dispatchEvent(up);
  // Neither event was cancelled, so the browser's own activation runs: Enter on keydown, Space on
  // keyup. Both end in a click on the focused control.
  if (!down.defaultPrevented && !up.defaultPrevented) element.click();
};

afterEach(cleanup);

it("is a button with the accessible name Logout, not a div with a click handler", () => {
  const onClick = jest.fn();
  render(<SidebarItem title="Logout" icon={icon} onClick={onClick} />);

  // The name a screen reader announces comes from the visible text, so there is nothing to keep in
  // sync and nothing that can disagree with what a sighted seller reads.
  const button = screen.getByRole("button", { name: "Logout" });
  expect(button.tagName).toBe("BUTTON");
  // A plain button, so it can never submit a form it is rendered inside.
  expect(button.getAttribute("type")).toBe("button");
});

it("reaches the handler on Enter", () => {
  const onClick = jest.fn();
  render(<SidebarItem title="Logout" icon={icon} onClick={onClick} />);

  pressKey(screen.getByRole("button", { name: "Logout" }), "Enter");

  expect(onClick).toHaveBeenCalledTimes(1);
});

it("reaches the handler on Space", () => {
  // Space separately from Enter: a browser activates Enter on keydown and Space on keyup, and a
  // hand-written keydown handler usually gets the second one wrong.
  const onClick = jest.fn();
  render(<SidebarItem title="Logout" icon={icon} onClick={onClick} />);

  pressKey(screen.getByRole("button", { name: "Logout" }), " ");

  expect(onClick).toHaveBeenCalledTimes(1);
});

it("keeps the row's markup valid inside a button", () => {
  // A button may only contain phrasing content. A div inside one is invalid markup that browsers
  // forgive and validators do not, and it is what the first version of this fix had.
  render(<SidebarItem title="Logout" icon={icon} onClick={() => undefined} />);

  const button = screen.getByRole("button", { name: "Logout" });
  expect(button.querySelector("div")).toBeNull();
  // The row is still the row: the icon and the label are inside it, in that order.
  expect(button.textContent).toBe("Logout");
  expect(button.querySelector("[data-testid='icon']")).not.toBeNull();
});

it("still renders a link when the item is a destination", () => {
  // The rail's other fourteen items are links and stay links: this fix is about the one item that
  // is an action, and a link that became a button would lose its open-in-new-tab and its href.
  render(<SidebarItem title="Products" icon={icon} href="/products" />);

  const link = screen.getByRole("link", { name: "Products" });
  expect(link.getAttribute("href")).toBe("/products");
  expect(screen.queryByRole("button")).toBeNull();
});

it("gives a destination row the same focus look as the Logout button", () => {
  // The rail showed two focus looks in one column: the blue inset ring on Logout, and the browser's
  // own heavy outline on every destination beside it. The ring lives on the row and answers
  // `group-focus-visible:`, which needs `group` on the focusable ancestor - the button carried it,
  // the link did not, and neither did the link remove the default outline.
  const { container: withButton } = render(
    <SidebarItem title="Logout" icon={icon} onClick={() => undefined} />,
  );
  const button = withButton.querySelector("button")!;
  const buttonRow = button.querySelector("span")!;
  cleanup();

  const { container: withLink } = render(
    <SidebarItem title="Products" icon={icon} href="/dashboard/all-products" />,
  );
  const link = withLink.querySelector("a")!;
  const linkRow = link.querySelector("span")!;

  // Matched as class tokens, not as substrings. Every ring class on the row begins with `group-`,
  // so `toContain("group")` was satisfied by `group-focus-visible:ring-2` - the case stayed green
  // with the bare `group` removed, which is exactly the state this fix exists to prevent. The same
  // prefix hazard applies to `focus-visible:outline-none`, which `group-focus-visible:outline-none`
  // would satisfy.
  const classes = (element: Element) =>
    String(element.className).split(/\s+/).filter(Boolean);

  // The same two properties on the focusable element...
  for (const focusable of [button, link]) {
    expect(classes(focusable)).toContain("group");
    expect(classes(focusable)).toContain("focus-visible:outline-none");
  }
  // ...and the same ring on the row inside it.
  for (const row of [buttonRow, linkRow]) {
    expect(classes(row)).toContain("group-focus-visible:ring-2");
    expect(classes(row)).toContain("group-focus-visible:ring-inset");
  }
});

it("draws the focus ring on the row, where the hover fill cannot paint over it", () => {
  // Paint order, expressed in the DOM: the element that carries the ring has to be the element that
  // paints the fill. An inset ring on the button is drawn under the row, and the row's opaque hover
  // background then covers it, which is the defect the render found. A box-shadow paints above its
  // own element's background, so ring and fill on one element cannot cover each other.
  render(<SidebarItem title="Logout" icon={icon} onClick={() => undefined} />);

  const button = screen.getByRole("button", { name: "Logout" });
  const row = button.firstElementChild as HTMLElement;

  expect(String(row.className).split(/\s+/)).toContain("group-focus-visible:ring-2");
  expect(String(row.className).split(/\s+/)).toContain("group-focus-visible:ring-inset");
  // The fill the ring used to disappear under, on the same element.
  expect(String(row.className).split(/\s+/)).toContain("hover:bg-gray-50");
  // And the button carries the group the row reads its focus state from, with no second ring of its
  // own: one indicator, and it is the one that cannot be covered.
  // The token, not a prefix: the row above carries group-focus-visible:ring-*, so
  // toContain("group") would stay green on a button with no group of its own (row 1859).
  expect(button.className.split(/\s+/)).toContain("group");
  expect(button.className).not.toContain("focus-visible:ring");
});

it("does not answer a plain click twice", () => {
  // The button has no key handler of its own, so a mouse click and a keyboard activation each reach
  // the handler exactly once. Two would mean the element is doing its own key handling on top of
  // the browser's.
  const onClick = jest.fn();
  render(<SidebarItem title="Logout" icon={icon} onClick={onClick} />);

  const button = screen.getByRole("button", { name: "Logout" });
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);
  pressKey(button, "Enter");
  expect(onClick).toHaveBeenCalledTimes(2);
});
