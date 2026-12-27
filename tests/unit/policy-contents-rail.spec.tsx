/**
 * @jest-environment jsdom
 */
// The Contents rail the nine policy pages now share.
//
// Before this component, each page carried its own copy: a nav fixed at 21% of the viewport
// with no breakpoint anywhere in any of the nine files, and a body offset written three ways
// (ml-[300px], ml-[22%], ml-[340px]). At 390 the rail kept half the screen and the body went
// off the right edge; on prohibites the body started at 22% against a rail fixed at 21%, so it
// overlapped the rail and the hero image cut the labels in half.
//
// What this pins is the part a person can act on: below lg there is a disclosure that opens
// and closes and names the same sections, every section is a link to its anchor, and the
// scroll-spy marks the section the reader is in - without throwing on a page that has no
// IntersectionObserver.
jest.mock("next/navigation", () => ({
  usePathname: () => "/policies/cases",
}));

import { act, fireEvent, render, cleanup, screen } from "@testing-library/react";
import {
  PolicyContentsRail,
  POLICY_BODY_OFFSET,
  type PolicySection,
} from "../../apps/user-ui/src/shared/components/policies/PolicyContentsRail";

const SECTIONS: PolicySection[] = [
  { id: "section1", title: "Opening a Case" },
  { id: "section2", title: "Case Eligibility" },
];

// jsdom has no IntersectionObserver, so the component's guard is what runs by default. This
// stub lets a case drive the observer the way a browser would.
let observers: Array<{ callback: IntersectionObserverCallback; observed: string[] }> = [];
class FakeObserver {
  callback: IntersectionObserverCallback;
  observed: string[] = [];
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    observers.push({ callback, observed: this.observed });
  }
  observe(el: Element) {
    this.observed.push(el.id);
  }
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}

afterEach(() => {
  cleanup();
  observers = [];
  delete (global as any).IntersectionObserver;
});

describe("the shared policy contents rail", () => {
  it("links every section to its own anchor", () => {
    render(<PolicyContentsRail sections={SECTIONS} />);

    const links = screen.getAllByRole("link", { name: /Opening a Case/ });
    expect(links.length).toBeGreaterThan(0);
    expect(links[0].getAttribute("href")).toBe("#section1");
    expect(screen.getAllByRole("link", { name: /Case Eligibility/ })[0].getAttribute("href")).toBe("#section2");
  });

  it("offers the contents as a closed disclosure on a phone, and opens it", () => {
    render(<PolicyContentsRail sections={SECTIONS} />);

    const toggle = screen.getByRole("button", { name: /contents/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // The panel names the same sections, and picking one closes the disclosure behind it.
    const inline = document.getElementById("policy-contents-inline")!;
    expect(inline.hasAttribute("hidden")).toBe(false);
    fireEvent.click(screen.getAllByRole("link", { name: /Case Eligibility/ })[0]);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("marks the section the reader is in, from the observer", () => {
    (global as any).IntersectionObserver = FakeObserver as any;
    render(
      <>
        <PolicyContentsRail sections={SECTIONS} />
        <div id="section1" />
        <div id="section2" />
      </>,
    );

    expect(observers.length).toBe(1);
    expect(observers[0].observed).toEqual(["section1", "section2"]);

    act(() => {
      observers[0].callback(
        [{ isIntersecting: true, target: { id: "section2" } } as any],
        {} as any,
      );
    });

    const active = screen.getAllByRole("link", { name: /Case Eligibility/ })[0];
    expect(String(active.className).split(/\s+/)).toContain("font-bold");
    const inactive = screen.getAllByRole("link", { name: /Opening a Case/ })[0];
    expect(inactive.className).not.toContain("font-bold");
  });

  it("renders without an observer rather than throwing, because the links still work", () => {
    expect((global as any).IntersectionObserver).toBeUndefined();
    render(<PolicyContentsRail sections={SECTIONS} />);
    expect(screen.getAllByRole("link", { name: /Opening a Case/ }).length).toBeGreaterThan(0);
  });

  it("exports the one body offset, which is the rail's own width and nothing below lg", () => {
    expect(POLICY_BODY_OFFSET).toBe("ml-0 lg:ml-[21%]");
  });
});
