/**
 * @jest-environment jsdom
 */
// Escape closes the product-details modal, and only while it is open.
//
// This is the fourth Escape handler in the user UI and the last one that was not on the shared
// hook (apps/user-ui/src/hooks/useEscapeToClose.ts, which the three off-canvas panels use since
// #1804). Two things were wrong with it: it carried no `isOpen` guard, and it was the fourth copy
// of a handler three panels already share. Neither call site can render a closed modal - both
// mount the component inside `{open && createPortal(...)}` - so the missing guard never fired in
// the app; what it cost was a hazard for the first caller that renders the component
// unconditionally. The old copy also listened on `window` where the hook listens on `document`,
// which was not a defect - a keydown bubbles through both - and moving it is consistency, so all
// four handlers share one target.
//
// The cases are per behaviour rather than one assertion: Escape closes the modal while it is open,
// a closed modal does not act on Escape (the guard a future unconditional caller needs), and the
// listener is gone after unmount.
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: any) => <img {...props} />,
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children }: any) => <>{children}</>,
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: null }) }));
jest.mock("apps/user-ui/src/hooks/useDeviceTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("apps/user-ui/src/hooks/useLocationTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));
jest.mock("apps/user-ui/src/store", () => ({
  __esModule: true,
  useStore: (selector?: any) => {
    const state = {
      addToCart: jest.fn(),
      showPersonalizationPrompt: false,
      showChatLoginPrompt: jest.fn(),
    };
    return selector ? selector(state) : state;
  },
}));

import { render, fireEvent, act } from "@testing-library/react";
import ProductDetailsCard from "../../apps/user-ui/src/shared/components/cards/product-details";

const product = {
  id: "p1",
  slug: "lamp",
  title: "Lamp",
  images: [],
  colors: [],
  sizes: [],
  ratings: 0,
  ratingsCount: 0,
  Shop: { id: "shop-1", name: "Shop" },
};

const mount = (isOpen: boolean) => {
  const setOpen = jest.fn();
  const view = render(
    <ProductDetailsCard data={product} setOpen={setOpen} isOpen={isOpen} />,
  );
  return { setOpen, view };
};

it("closes on Escape while the modal is open", () => {
  const { setOpen, view } = mount(true);

  fireEvent.keyDown(view.container.querySelector("div") ?? document.body, { key: "Escape" });

  expect(setOpen).toHaveBeenCalledTimes(1);
  expect(setOpen).toHaveBeenCalledWith(false);
});

it("does not act on Escape while the modal is closed", () => {
  // The case that was silent: the old listener was attached whether or not the modal was open,
  // so a closed card still answered the key. With the required `isOpen` prop the listener is not
  // attached at all in this state.
  const { setOpen, view } = mount(false);

  fireEvent.keyDown(document.body, { key: "Escape" });
  fireEvent.keyDown(view.container, { key: "Escape" });

  expect(setOpen).not.toHaveBeenCalled();
});

it("leaves no listener behind when it unmounts", () => {
  const { setOpen, view } = mount(true);
  view.unmount();

  act(() => {
    fireEvent.keyDown(document.body, { key: "Escape" });
  });

  expect(setOpen).not.toHaveBeenCalled();
});
