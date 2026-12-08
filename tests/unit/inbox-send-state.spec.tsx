/** @jest-environment jsdom */
import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

const chat = {
  conversationId: "c1", unreadCount: 0, lastMessage: "previous",
  seller: { id: "s1", name: "Seller" }, user: { id: "u1", name: "Buyer" },
};
const conversations = [chat];
const messages: any[] = [];
const socket = { readyState: 3, send: jest.fn(), onmessage: null };
const client = { setQueryData: jest.fn(), getQueryData: jest.fn(() => messages), invalidateQueries: jest.fn(async () => {}) };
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
// jsdom does not implement scrollIntoView, and the buyer page calls it from an
// animation frame after a send. Without this the frame can land while the ref is
// still mounted and throw into whichever case is running - which is what the two
// delete cases changed the timing of, not the send path itself.
(HTMLElement.prototype as any).scrollIntoView = jest.fn();

jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));

// The real pages own the handlers. Only the input widget is replaced, exposing
// both callbacks so this catches a missing guard in either text or image send.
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

beforeEach(() => { jest.clearAllMocks(); socket.readyState = WebSocket.CLOSED; });
afterEach(() => { cleanup(); messages.length = 0; });

for (const [side, Inbox] of [["buyer", BuyerInbox], ["seller", SellerInbox]] as const) {
  for (const state of [WebSocket.CONNECTING, WebSocket.CLOSED]) {
    it(`${side} refuses text and image before drawing a bubble when socket state is ${state}`, () => {
      socket.readyState = state;
      render(<Inbox />);
      fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "keep this draft" } });
      fireEvent.click(screen.getByText("Send text"));
      expect(screen.getByText(/Your message was not sent/)).toBeTruthy();
      expect((screen.getByLabelText("Draft") as HTMLInputElement).value).toBe("keep this draft");
      expect(client.setQueryData).not.toHaveBeenCalled();
      expect(socket.send).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText("Send image"));
      expect(screen.getByText(/Your image was not sent/)).toBeTruthy();
      expect(client.setQueryData).not.toHaveBeenCalled();
      expect(socket.send).not.toHaveBeenCalled();
    });
  }
  it(`${side} refuses an image independently while CLOSED`, () => {
    render(<Inbox />);
    fireEvent.click(screen.getByText("Send image"));
    expect(screen.getByText(/Your image was not sent/)).toBeTruthy();
    expect(client.setQueryData).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
  });
  it(`${side} can send text and image while OPEN`, () => {
    socket.readyState = WebSocket.OPEN;
    render(<Inbox />);
    fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "connected" } });
    fireEvent.click(screen.getByText("Send text"));
    expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('"messageBody":"connected"'));
    expect(client.setQueryData).toHaveBeenCalled();
    fireEvent.click(screen.getByText("Send image"));
    expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('"messageBody":"https://images.test/photo.png"'));
  });

  // Rows 441 and 1049. A refused delete left the page through window.alert, which the
  // reader can dismiss without reading and which no test can assert on. It is a line
  // in the page now, on both sides, beside the send error. With the fix removed this
  // case fails on the missing line rather than on a crash: the click still happens,
  // the request still fails, and the alert is still the only thing that reports it.
  it(`${side} reports a refused delete in the page rather than a browser alert`, async () => {
    const axiosInstance = jest.requireMock(
      side === "seller"
        ? "apps/seller-ui/src/utils/axiosInstance"
        : "apps/user-ui/src/utils/axiosInstance",
    ).default as any;
    axiosInstance.delete.mockRejectedValue(new Error("Request failed with status code 500"));
    const alertSpy = jest.spyOn(window, "alert").mockImplementation(() => {});
    jest.spyOn(window, "confirm").mockReturnValue(true);
    messages.push({
      id: "m1",
      senderType: side === "seller" ? "seller" : "user",
      messageBody: "mine",
      createdAt: new Date().toISOString(),
    });

    render(<Inbox />);
    fireEvent.click(screen.getByText("Delete"));

    expect(await screen.findByText("Could not delete the message. Try again.")).toBeTruthy();
    expect(alertSpy).not.toHaveBeenCalled();
  });
}

