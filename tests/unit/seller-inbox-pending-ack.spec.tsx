/** @jest-environment jsdom */
// Row 1402. The seller's inbox had the buyer's hole with one more consequence:
// a send the socket took and never answered left the bubble looking sent, the
// composer empty and nobody told, so the seller believed they had replied. The
// ack window marks that bubble failed and leaves the words on it.
import React from "react";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

const chat = {
  conversationId: "c1", unreadCount: 0, lastMessage: "earlier line",
  user: { id: "buyer_1", name: "Salma Adel" }, seller: { id: "seller_1", name: "Nour Textiles" },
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
const seller = { seller: { id: "seller_1", name: "Nour Textiles" } };
const context = { ws: socket, wsReady: true };

jest.mock("next/navigation", () => ({ useSearchParams: () => params, useRouter: () => router }));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => client,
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
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({ __esModule: true, default: () => seller }));
jest.mock("apps/seller-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
(HTMLElement.prototype as any).scrollIntoView = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: jest.fn(async () => ({ data: {} })), delete: jest.fn() } }));
jest.mock("apps/seller-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  default: ({ message, setMessage, onSendMessage, onSendImage }: any) => (
    <form onSubmit={onSendMessage}>
      <input aria-label="Draft" value={message} onChange={(e) => setMessage(e.target.value)} />
      <button type="submit">Send text</button>
      <button type="button" onClick={() => onSendImage("https://images.test/photo.png")}>Send image</button>
    </form>
  ),
}));

import SellerInbox from "../../apps/seller-ui/src/app/(routes)/dashboard/inbox/page";

const settled = { id: "m0", content: "earlier line", senderType: "seller", senderId: "seller_1", createdAt: "2026-12-09T10:00:00.000Z" };
const WINDOW = 10000;
const FAILED_LINE = "Not sent. Tap to retry.";
const thread = () => store.get(JSON.stringify(["messages", "c1"])) ?? [];
const bubble = (id: string) => thread().find((m: any) => m.id === id);
const composer = () => (screen.getByLabelText("Draft") as HTMLInputElement).value;
const deliver = (frame: any) => act(() => { socket.onmessage({ data: JSON.stringify(frame) }); });
const wait = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const echo = (id: string, clientMessageId: string, content: string) => ({
  type: "NEW_MESSAGE",
  payload: { id, conversationId: "c1", senderId: "seller_1", senderType: "seller", content, createdAt: "2026-12-09T10:00:05.000Z", clientMessageId },
});
const sendText = (text: string) => {
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: text } });
  fireEvent.click(screen.getByText("Send text"));
};
const sentId = () => JSON.parse(socket.send.mock.calls[socket.send.mock.calls.length - 1][0]).clientMessageId;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  listeners.clear();
  store.clear();
  store.set(JSON.stringify(["messages", "c1"]), [settled]);
  socket.readyState = 1;
  socket.send.mockImplementation(() => {});
});
afterEach(() => { cleanup(); jest.useRealTimers(); });

it("keeps an unanswered send in the thread, wearing its failure, and says nothing else", async () => {
  render(<SellerInbox />);
  sendText("did the buyer get this?");
  const id = sentId();

  expect(bubble(id).isOptimistic).toBe(true);
  expect(composer()).toBe("");
  expect(screen.queryByText(FAILED_LINE)).toBeNull();

  await wait(WINDOW);

  expect(bubble(id).failed).toBe(true);
  expect(bubble(id).content).toBe("did the buyer get this?");
  expect(screen.getAllByText("did the buyer get this?").length).toBeGreaterThan(0);
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();
  expect(composer()).toBe("");
});

it("takes a refused send back and lets the window say nothing over it", async () => {
  // The ERROR frame answers for the bubble itself: it leaves the thread and the
  // words go back to the composer, so the window that closes later has nothing
  // left to mark. This is the case that makes a settleAck call on the failure
  // path unnecessary rather than merely untested.
  render(<SellerInbox />);
  sendText("too fast");
  const id = sentId();

  deliver({ type: "ERROR", payload: { code: "rate_limited", message: "You are sending messages too quickly.", conversationId: "c1", clientMessageId: id } });

  expect(bubble(id)).toBeUndefined();
  expect(composer()).toBe("too fast");
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
  const afterReject = thread().length;

  await wait(WINDOW * 2);

  expect(thread().length).toBe(afterReject);
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
  expect(composer()).toBe("too fast");
});

it("does nothing when the echo arrives inside the window", async () => {
  render(<SellerInbox />);
  sendText("this one lands");
  const id = sentId();

  deliver(echo("m1", id, "this one lands"));
  await wait(WINDOW * 2);

  expect(screen.queryByText(FAILED_LINE)).toBeNull();
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m1"]);
});

it("leaves a rejected send to the server's own reason instead of speaking twice", async () => {
  render(<SellerInbox />);
  sendText("too fast");
  const id = sentId();

  deliver({ type: "ERROR", payload: { code: "rate_limited", message: "You are sending messages too quickly.", conversationId: "c1", clientMessageId: id } });
  await wait(WINDOW * 2);

  expect(screen.getByText("You are sending messages too quickly.")).toBeTruthy();
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
});

it("does not swallow words typed while the window is still open", async () => {
  render(<SellerInbox />);
  sendText("first thing");
  const id = sentId();

  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "second thing" } });
  await wait(WINDOW);

  expect(composer()).toBe("second thing");
  expect(bubble(id).content).toBe("first thing");
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();
});

it("reports an unanswered image on its own bubble", async () => {
  render(<SellerInbox />);
  fireEvent.click(screen.getByText("Send image"));
  const id = sentId();

  await wait(WINDOW);

  expect(bubble(id).failed).toBe(true);
  expect(screen.getByText(FAILED_LINE)).toBeTruthy();
  expect(composer()).toBe("");
});

it("re-sends a failed bubble under the id it already has", async () => {
  render(<SellerInbox />);
  sendText("try me twice");
  const id = sentId();
  await wait(WINDOW);

  fireEvent.click(screen.getByText(FAILED_LINE));

  const retry = JSON.parse(socket.send.mock.calls[socket.send.mock.calls.length - 1][0]);
  expect(retry.clientMessageId).toBe(id);
  expect(retry.messageBody).toBe("try me twice");
  expect(bubble(id).failed).toBe(false);

  deliver(echo("m3", id, "try me twice"));
  expect(thread().map((m: any) => m.id)).toEqual(["m0", "m3"]);
  expect(screen.queryByText(FAILED_LINE)).toBeNull();
});
