/** @jest-environment jsdom */
// Row 1386. WebSocket.send() only throws while the socket is CONNECTING; on
// CLOSING or CLOSED it discards the data without a word, and nothing awaits the
// send handler - so a discarded send left the bubble in the thread as if it had
// gone, the composer emptied and the reader told nothing. The page cannot catch
// that throw, because there is no throw. What it can hold the service to is the
// answer: every stored message is echoed back to its sender with the
// clientMessageId of the bubble that asked, and a refused one is answered with
// the ERROR frame. These cases drive a socket that accepts the send and answers
// nothing, which is the real shape of the defect.
import React from "react";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

const chat = {
  conversationId: "c1", unreadCount: 0, lastMessage: "earlier line",
  seller: { id: "s1", name: "Seller" }, user: { id: "u1", name: "Buyer" },
};
const conversations = [chat];
const socket: any = { readyState: 1, send: jest.fn(), onmessage: null };

const store = new Map<string, any>();
const listeners = new Set<() => void>();
const client = {
  setQueryData: jest.fn((key: any, updater: any) => {
    const k = JSON.stringify(key);
    const next = typeof updater === "function" ? updater(store.get(k)) : updater;
    store.set(k, next);
    listeners.forEach((notify) => notify());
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
  // The thread renders what the cache holds, and a write to the cache repaints -
  // the same thing react-query's own subscription does, without a provider.
  useQuery: ({ queryKey }: any) => {
    const [, force] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => {
      listeners.add(force);
      return () => { listeners.delete(force); };
    }, []);
    const data =
      queryKey[0] === "messages" ? store.get(JSON.stringify(queryKey)) ?? [] : conversations;
    return { data, isLoading: false };
  },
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
const FAILED_LINE = "Not sent. Tap to retry.";
const thread = () => store.get(JSON.stringify(["messages", "c1"])) ?? [];
const bubble = (id: string) => thread().find((m: any) => m.id === id);
const composer = () => (screen.getByLabelText("Draft") as HTMLInputElement).value;
const deliver = (frame: any) => act(() => { socket.onmessage({ data: JSON.stringify(frame) }); });
const wait = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const echo = (id: string, clientMessageId: string, content: string) => ({
  type: "NEW_MESSAGE",
  payload: { id, conversationId: "c1", senderId: "u1", senderType: "user", content, createdAt: "2026-12-09T10:00:05.000Z", clientMessageId },
});

const sendText = (text: string) => {
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: text } });
  fireEvent.click(screen.getByText("Send text"));
};
const sentId = () => {
  const call = socket.send.mock.calls[socket.send.mock.calls.length - 1];
  return JSON.parse(call[0]).clientMessageId;
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  listeners.clear();
  store.clear();
  store.set(JSON.stringify(["messages", "c1"]), [settled]);
  socket.readyState = 1;
  // The socket takes the frame and answers nothing: the send was discarded on a
  // socket that had already left OPEN, which is the case with no exception.
  socket.send.mockImplementation(() => {});
});
afterEach(() => { cleanup(); jest.useRealTimers(); });

it("keeps an unanswered send in the thread, wearing its failure, and says nothing else", async () => {
  render(<Inbox />);
  sendText("was this stored?");
  const id = sentId();

  // On screen and unconfirmed before the window closes, and the composer is empty.
  expect(bubble(id).isOptimistic).toBe(true);
  expect(composer()).toBe("");
  expect(screen.queryByText(FAILED_LINE)).toBeNull();

  await wait(WINDOW);

  // The words are still in the thread, on the bubble that was drawn for them.
  expect(bubble(id).failed).toBe(true);
  expect(bubble(id).content).toBe("was this stored?");
  // The thread and the sidebar both draw that line; the bubble is what matters here.
  expect(screen.getAllByText("was this stored?").length).toBeGreaterThan(0);
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();
  // Nothing was restored into the composer, so nothing invites a second send.
  expect(composer()).toBe("");
});

it("does nothing when the echo arrives inside the window", async () => {
  render(<Inbox />);
  sendText("this one lands");
  const id = sentId();

  deliver(echo("m1", id, "this one lands"));
  await wait(WINDOW * 2);

  expect(screen.queryByText(FAILED_LINE)).toBeNull();
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m1"]);
});

it("leaves a rejected send to the server's own reason instead of speaking twice", async () => {
  render(<Inbox />);
  sendText("too fast");
  const id = sentId();

  deliver({ type: "ERROR", payload: { code: "rate_limited", message: "You are sending messages too quickly.", conversationId: "c1", clientMessageId: id } });
  await wait(WINDOW * 2);

  expect(screen.getByText("You are sending messages too quickly.")).toBeTruthy();
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
});

it("flips the failed bubble to sent when the answer arrives after the window", async () => {
  render(<Inbox />);
  sendText("slow but stored");
  const id = sentId();

  await wait(WINDOW);
  expect(bubble(id).failed).toBe(true);
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();

  deliver(echo("m2", id, "slow but stored"));

  // One object whose state changed: no failure line left over, no second copy,
  // and nothing in the composer to send again.
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m2"]);
  expect(composer()).toBe("");
});

it("does not swallow words typed while the window is still open", async () => {
  render(<Inbox />);
  sendText("first thing");
  const id = sentId();

  // The buyer starts the next message before the window closes.
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "second thing" } });
  await wait(WINDOW);

  expect(composer()).toBe("second thing");
  expect(bubble(id).content).toBe("first thing");
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();
});

it("reports an unanswered image on its own bubble, with no words to lose", async () => {
  render(<Inbox />);
  fireEvent.click(screen.getByText("Send image"));
  const id = sentId();

  await wait(WINDOW);

  expect(bubble(id).failed).toBe(true);
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();
  expect(composer()).toBe("");
});

it("re-sends a failed bubble under the id it already has", async () => {
  render(<Inbox />);
  sendText("try me twice");
  const id = sentId();
  await wait(WINDOW);
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();

  fireEvent.click(screen.getByText(FAILED_LINE));

  const retry = JSON.parse(socket.send.mock.calls[socket.send.mock.calls.length - 1][0]);
  // The same id the first attempt used: storage is keyed on it, so a retry of a
  // message that did land answers with the stored row instead of storing twice.
  expect(retry.clientMessageId).toBe(id);
  expect(retry.messageBody).toBe("try me twice");
  expect(bubble(id).failed).toBe(false);

  // And the answer settles it like any other send.
  deliver(echo("m3", id, "try me twice"));
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m3"]);
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
});
