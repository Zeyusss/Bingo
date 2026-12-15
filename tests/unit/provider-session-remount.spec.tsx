/**
 * @jest-environment jsdom
 */
// The session resolving must not remount the page under the root provider.
//
// Both apps used to switch the root of `children` from a bare fragment to the
// socket provider once the session resolved:
//
//   {user && <WebSocketProvider user={user}>{children}</WebSocketProvider>}
//   {!user && children}
//
// The element type at that position changes, so React unmounts the subtree and
// mounts a new one. Every page's mount effects run twice, and a plain useEffect
// fetch goes out twice - on a production build the buyer's header asked
// /product/api/search-popular twice for one page view. React-query reads hid it,
// because a cache hit costs nothing; a fetch in an effect does not.
//
// Two properties are pinned, and the second is the one the old shape was there for:
// a child's mount effect runs once across the session resolving, and no socket is
// built while the session is still null.
import React from "react";
import { render, cleanup, act } from "@testing-library/react";

jest.mock("lucide-react", () => {
  const Icon = () => null;
  return new Proxy({}, { get: () => Icon });
});
jest.mock("../../apps/user-ui/src/shared/providers/ToastProvider", () => ({
  __esModule: true,
  default: ({ children }: any) => <>{children}</>,
}));
jest.mock("../../apps/user-ui/src/shared/components/ClientRestrictionWrapper", () => ({
  __esModule: true,
  default: ({ children }: any) => <>{children}</>,
}));
jest.mock("../../apps/user-ui/src/shared/components/comparison/ComparisonTray", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../../apps/user-ui/src/shared/components/comparison/ComparisonNotifications", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../../apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("../../apps/seller-ui/src/hooks/useSeller", () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
}));

import useUser from "../../apps/user-ui/src/hooks/useUser";
import useSeller from "../../apps/seller-ui/src/hooks/useSeller";
import { ProvidersWithWebSocket as BuyerRoot } from "../../apps/user-ui/src/app/providers";
import { ProvidersWithWebSocket as SellerRoot } from "../../apps/seller-ui/src/app/provider";

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  onopen: ((e?: any) => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  onclose: ((e?: any) => void) | null = null;
  onerror: ((e?: any) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  close() {}
}

const mounts: string[] = [];
const Child = () => {
  React.useEffect(() => {
    mounts.push("mounted");
  }, []);
  return <span data-testid="child">page</span>;
};

const sessionOf = (id: string | null) => ({ user: id ? { id } : null, isLoading: false });

beforeEach(() => {
  mounts.length = 0;
  FakeSocket.instances = [];
  (global as any).WebSocket = FakeSocket;
  process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI = "ws://chat.test";
  process.env.NEXT_PUBLIC_SERVER_URL = "http://api.test";
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

it("does not remount the page when the buyer's session resolves", () => {
  (useUser as jest.Mock).mockReturnValue(sessionOf(null));
  const { rerender } = render(
    <BuyerRoot>
      <Child />
    </BuyerRoot>,
  );
  expect(mounts).toHaveLength(1);
  // The old shape's reason for existing: nothing connects before a session exists.
  expect(FakeSocket.instances).toHaveLength(0);

  (useUser as jest.Mock).mockReturnValue(sessionOf("buyer-1"));
  act(() => {
    rerender(
      <BuyerRoot>
        <Child />
      </BuyerRoot>,
    );
  });

  expect(mounts).toHaveLength(1);
  expect(FakeSocket.instances).toHaveLength(1);
  expect(FakeSocket.instances[0].url).toBe("ws://chat.test");
});

it("does not remount the dashboard when the seller's session resolves", () => {
  (useSeller as jest.Mock).mockReturnValue({ seller: null });
  const { rerender } = render(
    <SellerRoot>
      <Child />
    </SellerRoot>,
  );
  expect(mounts).toHaveLength(1);
  expect(FakeSocket.instances).toHaveLength(0);

  (useSeller as jest.Mock).mockReturnValue({ seller: { id: "seller-1" } });
  act(() => {
    rerender(
      <SellerRoot>
        <Child />
      </SellerRoot>,
    );
  });

  expect(mounts).toHaveLength(1);
  expect(FakeSocket.instances).toHaveLength(1);
});
