/** @jest-environment jsdom */
// Row 1050: a refusal belongs to the thread that raised it.
//
// Each inbox holds two refusals - a message the server would not take, and a
// message it would not delete - and both are cleared in an effect keyed on the
// route's conversationId. Without that effect the line raised in thread A is
// still on screen over thread B, describing a message that is not there, which
// reads as a failure of the conversation the reader has just opened.
//
// The buyer's send path was driven on a real build before this spec existed: a
// refused send, a click on another conversation, and no [role="alert"] left in
// the document. The seller's inbox and the delete refusal on either side had
// never been driven, so all four are here. Each case raises the refusal first
// and asserts the line is on the screen, so a case cannot pass by never putting
// one there, and each is pinned by a mutation named in the PR body.
import { render, screen, fireEvent, cleanup, act, within } from "@testing-library/react";

// Two threads, because the point of every case is moving between them. A switch
// is a rerender with the route's conversationId changed, which is what a click
// in the sidebar does: router.push(`?conversationId=...`).
const conversations = [
  {
    conversationId: "c1",
    unreadCount: 0,
    lastMessage: "previous",
    seller: { id: "s1", name: "Seller" },
    user: { id: "u1", name: "Buyer" },
  },
  {
    conversationId: "c2",
    unreadCount: 0,
    lastMessage: "other",
    seller: { id: "s1", name: "Seller" },
    user: { id: "u2", name: "Other buyer" },
  },
];
let openConversation = "c1";
const messages: any[] = [];
const socket = { readyState: 3, send: jest.fn(), onmessage: null };
const client = {
  setQueryData: jest.fn(),
  getQueryData: jest.fn(() => messages),
  invalidateQueries: jest.fn(async () => {}),
};
const params = { get: () => openConversation };
const router = { push: jest.fn() };
const buyer = { user: { id: "u1" } };
const seller = { seller: { id: "s1" } };
const context = { ws: socket, wsReady: false };

jest.mock("next/navigation", () => ({
  useSearchParams: () => params,
  useRouter: () => router,
}));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => client,
  useQuery: ({ queryKey }: any) => ({
    data: queryKey[0] === "messages" ? messages : conversations,
    isLoading: false,
  }),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({ __esModule: true, default: () => buyer }));
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({ __esModule: true, default: () => seller }));
jest.mock("apps/user-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
jest.mock("apps/seller-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { conversations, messages: [] } })), delete: jest.fn() },
}));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { conversations, messages: [] } })), delete: jest.fn() },
}));
jest.mock("apps/user-ui/src/utils/protected", () => ({ isProtected: {} }));

// jsdom has no layout. The pages scroll the thread into view after a send, and
// an unstubbed scrollIntoView throws into whichever case is running.
(HTMLElement.prototype as any).scrollIntoView = jest.fn();

// The real pages own the handlers; only the composer is replaced, exposing both
// send callbacks so a case can raise a refusal the way a reader does.
const input = ({ message, setMessage, onSendMessage, onSendImage }: any) => (
  <form onSubmit={onSendMessage}>
    <input aria-label="Draft" value={message} onChange={(e) => setMessage(e.target.value)} />
    <button type="submit">Send text</button>
    <button type="button" onClick={() => onSendImage("https://images.test/photo.png")}>
      Send image
    </button>
  </form>
);
jest.mock("apps/user-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  default: (props: any) => input(props),
}));
jest.mock("apps/seller-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  default: (props: any) => input(props),
}));

import BuyerInbox from "../../apps/user-ui/src/app/(routes)/inbox/page";
import SellerInbox from "../../apps/seller-ui/src/app/(routes)/dashboard/inbox/page";

// Everything on the screen that a screen reader would announce as a failure.
const alerts = () => document.querySelectorAll('[role="alert"]');

// A rerender settles the page's effects and any promise the refusal came back
// on, so the assertion below it is about a page that has finished rendering.
const settle = async () => {
  await act(async () => {
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  });
};

const axiosFor = (side: "buyer" | "seller") =>
  jest.requireMock(
    side === "seller"
      ? "apps/seller-ui/src/utils/axiosInstance"
      : "apps/user-ui/src/utils/axiosInstance",
  ).default as any;

beforeEach(() => {
  jest.clearAllMocks();
  messages.length = 0;
  openConversation = "c1";
  socket.readyState = WebSocket.CLOSED;
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

for (const [side, Inbox] of [
  ["buyer", BuyerInbox],
  ["seller", SellerInbox],
] as const) {
  describe(`${side} inbox: a refusal does not outlive its conversation`, () => {
    it("takes a refused send off the screen when the reader opens another thread", async () => {
      const { rerender } = render(<Inbox />);
      await settle();

      fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "still here?" } });
      fireEvent.click(screen.getByText("Send text"));

      // The refusal is raised and on the screen: the socket is closed, so this is
      // the page's own line rather than a server answer.
      expect(screen.getByText(/Your message was not sent/)).toBeTruthy();
      expect(alerts()).toHaveLength(1);

      openConversation = "c2";
      rerender(<Inbox />);
      await settle();

      // Thread B says nothing about a send that was refused in thread A.
      expect(alerts()).toHaveLength(0);
      expect(screen.queryByText(/Your message was not sent/)).toBeNull();
    });

    it("takes a refused delete off the screen when the reader opens another thread", async () => {
      axiosFor(side).delete.mockRejectedValue(new Error("Request failed with status code 500"));
      jest.spyOn(window, "confirm").mockReturnValue(true);
      messages.push({
        id: "m1",
        senderType: side === "seller" ? "seller" : "user",
        messageBody: "mine",
        createdAt: new Date().toISOString(),
      });

      const { rerender } = render(<Inbox />);
      await settle();

      fireEvent.click(screen.getByText("Delete"));
      expect(await screen.findByText("Could not delete the message. Try again.")).toBeTruthy();
      expect(alerts()).toHaveLength(1);

      openConversation = "c2";
      rerender(<Inbox />);
      await settle();

      expect(alerts()).toHaveLength(0);
      expect(screen.queryByText("Could not delete the message. Try again.")).toBeNull();
    });
  });
}

// The row's other half, and the reason it was registered: the two inboxes drew
// one message two ways. The buyer's refusal is a bordered line with a Dismiss;
// the seller's was a bare line, so the only ways out of it were to attempt the
// action again or to leave the thread. It is the buyer's shape now, in both
// boxes, and the parity case is what says so rather than the class string
// happening to match by hand.
describe("the seller's refusal offers the way out the buyer's already had", () => {
  it("dismisses a refused send", async () => {
    render(<SellerInbox />);
    await settle();
    fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "still here?" } });
    fireEvent.click(screen.getByText("Send text"));

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Your message was not sent");
    fireEvent.click(within(alert).getByText("Dismiss"));

    expect(alerts()).toHaveLength(0);
  });

  it("dismisses a refused delete", async () => {
    axiosFor("seller").delete.mockRejectedValue(new Error("Request failed with status code 500"));
    jest.spyOn(window, "confirm").mockReturnValue(true);
    messages.push({
      id: "m1",
      senderType: "seller",
      messageBody: "mine",
      createdAt: new Date().toISOString(),
    });

    render(<SellerInbox />);
    await settle();
    fireEvent.click(screen.getByText("Delete"));
    expect(await screen.findByText("Could not delete the message. Try again.")).toBeTruthy();

    const alert = screen.getByRole("alert");
    fireEvent.click(within(alert).getByText("Dismiss"));

    expect(alerts()).toHaveLength(0);
  });

  it("draws a refusal exactly the way the buyer's inbox draws it", async () => {
    render(<SellerInbox />);
    await settle();
    fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "still here?" } });
    fireEvent.click(screen.getByText("Send text"));
    const sellerClass = screen.getByRole("alert").className;
    cleanup();

    render(<BuyerInbox />);
    await settle();
    fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "still here?" } });
    fireEvent.click(screen.getByText("Send text"));
    const buyerClass = screen.getByRole("alert").className;

    expect(sellerClass).toBe(buyerClass);
  });
});
