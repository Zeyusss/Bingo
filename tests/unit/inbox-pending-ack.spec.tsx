/** @jest-environment jsdom */
// Row 1386. WebSocket.send() only throws while the socket is CONNECTING; on
// CLOSING or CLOSED it discards the data without a word, and nothing awaits the
// send handler - so a discarded send left the bubble in the thread as if it had
// gone, the composer emptied and the reader told nothing. The page cannot catch
// that throw, because there is no throw. What it can hold the service to is the
// answer: every stored message is echoed back to its sender with the
// clientMessageId of the bubble that asked, and a refused one is answered with
// the ERROR frame. These cases drive a socket that accepts the send and never
// answers, which is the real shape of the defect.
import React from "react";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

const chat = {
  conversationId: "c1", unreadCount: 0, lastMessage: "earlier line",
  seller: { id: "s1", name: "Seller" }, user: { id: "u1", name: "Buyer" },
};
const conversations = [chat];
const messages: any[] = [];
const socket: any = { readyState: 1, send: jest.fn(), onmessage: null };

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
const context = { ws: socket, wsReady: true };

jest.mock("next/navigation", () => ({ useSearchParams: () => params, useRouter: () => router }));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => client,
  useQuery: ({ queryKey }: any) => ({ data: queryKey[0] === "messages" ? messages : conversations, isLoading: false }),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({ __esModule: true, default: () => buyer }));
jest.mock("apps/user-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
(HTMLElement.prototype as any).scrollIntoView = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));
jest.mock("apps/user-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  default: ({ message, setMessage, onSendMessage, onSendImage }: any) => (
    <form onSubmit={onSendMessage}>
      <input aria-label="Draft" value={message} onChange={(e) => setMessage(e.target.value)} />
      <button type="submit">Send text</button>
      <button type="button" onClick={() => onSendImage("https://images.test/photo.png")}>Send image</button>
    </form>
  ),
}));

import Inbox from "../../apps/user-ui/src/app/(routes)/inbox/page";

const settled = { id: "m0", content: "earlier line", senderType: "user", createdAt: "2026-12-09T10:00:00.000Z" };
const WINDOW = 10000;
const thread = () => store.get(JSON.stringify(["messages", "c1"])) ?? [];
const optimistic = () => thread().filter((m: any) => m.isOptimistic);
const deliver = (frame: any) => act(() => { socket.onmessage({ data: JSON.stringify(frame) }); });
const wait = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  store.clear();
  store.set(JSON.stringify(["messages", "c1"]), [settled]);
  socket.readyState = 1;
  // The socket takes the frame and answers nothing: the send was discarded on a
  // socket that had already left OPEN, which is the case with no exception.
  socket.send.mockImplementation(() => {});
});
afterEach(() => { cleanup(); jest.useRealTimers(); });

it("takes an unanswered send off the thread, says so, and hands the words back", async () => {
  render(<Inbox />);
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "was this stored?" } });
  fireEvent.click(screen.getByText("Send text"));

  // The bubble is on screen and the composer is empty before the window closes.
  expect(optimistic()).toHaveLength(1);
  expect((screen.getByLabelText("Draft") as HTMLInputElement).value).toBe("");

  await wait(WINDOW);

  expect(screen.getByText(/Chat is reconnecting\. Your message was not sent/)).toBeTruthy();
  expect(optimistic()).toHaveLength(0);
  expect(thread().map((m: any) => m.id)).toEqual(["m0"]);
  expect((screen.getByLabelText("Draft") as HTMLInputElement).value).toBe("was this stored?");
});

it("does nothing when the echo arrives inside the window", async () => {
  render(<Inbox />);
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "this one lands" } });
  fireEvent.click(screen.getByText("Send text"));
  const id = optimistic()[0].id;

  deliver({ type: "NEW_MESSAGE", payload: { id: "m1", conversationId: "c1", senderId: "u1", senderType: "user", content: "this one lands", createdAt: "2026-12-09T10:00:01.000Z", clientMessageId: id } });
  await wait(WINDOW * 2);

  expect(screen.queryByText(/Chat is reconnecting/)).toBeNull();
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m1"]);
});

it("leaves a rejected send to the server's own reason instead of speaking twice", async () => {
  render(<Inbox />);
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "too fast" } });
  fireEvent.click(screen.getByText("Send text"));
  const id = optimistic()[0].id;

  deliver({ type: "ERROR", payload: { code: "rate_limited", message: "You are sending messages too quickly.", conversationId: "c1", clientMessageId: id } });
  await wait(WINDOW * 2);

  expect(screen.getByText("You are sending messages too quickly.")).toBeTruthy();
  expect(screen.queryByText(/Chat is reconnecting/)).toBeNull();
  expect(optimistic()).toHaveLength(0);
});

it("takes the failure line back when the answer arrives after the window", async () => {
  render(<Inbox />);
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "slow but stored" } });
  fireEvent.click(screen.getByText("Send text"));
  const id = optimistic()[0].id;

  await wait(WINDOW);
  expect(screen.getByText(/Chat is reconnecting\. Your message was not sent/)).toBeTruthy();

  deliver({ type: "NEW_MESSAGE", payload: { id: "m2", conversationId: "c1", senderId: "u1", senderType: "user", content: "slow but stored", createdAt: "2026-12-09T10:00:02.000Z", clientMessageId: id } });

  expect(screen.queryByText(/Chat is reconnecting/)).toBeNull();
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m2"]);
});

it("reports an unanswered image the same way, without putting a URL in the composer", async () => {
  render(<Inbox />);
  fireEvent.click(screen.getByText("Send image"));
  expect(optimistic()).toHaveLength(1);

  await wait(WINDOW);

  expect(screen.getByText(/Chat is reconnecting\. Your image was not sent/)).toBeTruthy();
  expect(optimistic()).toHaveLength(0);
  expect((screen.getByLabelText("Draft") as HTMLInputElement).value).toBe("");
});
