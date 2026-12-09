/** @jest-environment jsdom */
// Rows 563 and 849. A message the server refused was still on screen as if it had
// been sent: the seller's inbox handled a ws.send that throws, but had no branch
// for the ERROR frame the server answers with, so the bubble stayed and the
// sidebar kept the line the send wrote. The buyer's inbox has answered that frame
// since row 441; this asserts both inboxes do, against the frame the server really
// sends (apps/chatting-service/src/websocket.ts:390-404):
//   { type: "ERROR", payload: { code, message, conversationId?, clientMessageId? } }
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

const chat = {
  conversationId: "c1", unreadCount: 0, lastMessage: "previous",
  seller: { id: "s1", name: "Seller" }, user: { id: "u1", name: "Buyer" },
};
const conversations = [chat];
const messages: any[] = [];
const socket: any = { readyState: 3, send: jest.fn(), onmessage: null };

// A cache that applies the updater the page passes, so a case can look at the
// thread the page is actually holding rather than at a call count.
const store = new Map<string, any>();
const client = {
  setQueryData: jest.fn((key: any, updater: any) => {
    const k = JSON.stringify(key);
    const next = typeof updater === "function" ? updater(store.get(k)) : updater;
    store.set(k, next);
    return next;
  }),
  getQueryData: jest.fn((key: any) => store.get(JSON.stringify(key))),
  invalidateQueries: jest.fn(async () => {}),
};
const params = { get: () => "c1" };
const router = { push: jest.fn() };
const buyer = { user: { id: "u1" } };
const seller = { seller: { id: "s1" } };
const context = { ws: socket, wsReady: false };

jest.mock("next/navigation", () => ({ useSearchParams: () => params, useRouter: () => router }));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => client,
  useQuery: ({ queryKey }: any) => ({ data: queryKey[0] === "messages" ? messages : conversations, isLoading: false }),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({ __esModule: true, default: () => buyer }));
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({ __esModule: true, default: () => seller }));
jest.mock("apps/user-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
jest.mock("apps/seller-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
(HTMLElement.prototype as any).scrollIntoView = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));

const input = ({ message, setMessage, onSendMessage, onSendImage }: any) => (
  <form onSubmit={onSendMessage}>
    <input aria-label="Draft" value={message} onChange={(e) => setMessage(e.target.value)} />
    <button type="submit">Send text</button>
    <button type="button" onClick={() => onSendImage("https://images.test/photo.png")}>Send image</button>
  </form>
);
jest.mock("apps/user-ui/src/shared/components/chats/chatinput", () => ({ __esModule: true, default: (props: any) => input(props) }));
jest.mock("apps/seller-ui/src/shared/components/chats/chatinput", () => ({ __esModule: true, default: (props: any) => input(props) }));

import BuyerInbox from "../../apps/user-ui/src/app/(routes)/inbox/page";
import SellerInbox from "../../apps/seller-ui/src/app/(routes)/dashboard/inbox/page";

const settled = { id: "m0", content: "previous", senderType: "user", createdAt: "2026-12-09T10:00:00.000Z" };

// The frame the server sends, built the way it builds it: code, message, and the
// two ids only when it has them.
const errorFrame = (payload: Record<string, unknown>) =>
  JSON.stringify({ type: "ERROR", payload });

const sendText = (text: string) => {
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: text } });
  fireEvent.click(screen.getByText("Send text"));
  const sent = JSON.parse((socket.send as jest.Mock).mock.calls.at(-1)[0]);
  return sent;
};

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  store.set(JSON.stringify(["messages", "c1"]), [settled]);
  socket.readyState = WebSocket.OPEN;
});
afterEach(() => { cleanup(); messages.length = 0; });

for (const [side, Inbox] of [["buyer", BuyerInbox], ["seller", SellerInbox]] as const) {
  it(`${side} takes the bubble back and says why when the server rejects the frame`, () => {
    render(<Inbox />);
    const sent = sendText("this will be rejected");
    expect(sent.clientMessageId).toBeTruthy();
    // The bubble this tab drew is in the thread before the server answers.
    expect(store.get(JSON.stringify(["messages", "c1"])).map((m: any) => m.id))
      .toEqual(["m0", sent.clientMessageId]);

    act(() => {
      socket.onmessage({
        data: errorFrame({
          code: "RATE_LIMITED",
          message: "You are sending messages too quickly. Wait a moment and try again.",
          conversationId: "c1",
          clientMessageId: sent.clientMessageId,
        }),
      });
    });

    // The reason is on the page, not in a console.
    expect(
      screen.getByText("You are sending messages too quickly. Wait a moment and try again.")
    ).toBeTruthy();
    // And the bubble that was never stored is off the thread.
    expect(store.get(JSON.stringify(["messages", "c1"])).map((m: any) => m.id)).toEqual(["m0"]);
    // The text is back in the composer rather than lost.
    expect((screen.getByLabelText("Draft") as HTMLInputElement).value).toBe("this will be rejected");
    // The sidebar no longer claims the rejected line went out.
    expect(document.body.textContent).not.toContain("this will be rejected");
  });

  it(`${side} still answers a bare frame with no ids by taking every unconfirmed bubble off`, () => {
    render(<Inbox />);
    sendText("no ids on the frame");
    act(() => {
      socket.onmessage({
        data: errorFrame({ code: "REJECTED", message: "Your message was not sent. Try again." }),
      });
    });
    expect(screen.getByText("Your message was not sent. Try again.")).toBeTruthy();
    expect(store.get(JSON.stringify(["messages", "c1"])).map((m: any) => m.id)).toEqual(["m0"]);
  });
}
