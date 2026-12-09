/** @jest-environment jsdom */
// Row 1402, the seller half of the same shape: the seller sends, the service stores
// the row, the echo is lost because the socket drops in between, the ack window
// marks the bubble failed, the socket comes back and the thread refetches. The
// server page now holds the stored message and the cache still holds the failed
// bubble - rendered naively, the thread shows the message and, directly under
// it, the same message wearing "Not sent". This drives that whole sequence with
// the page's own queryFn, not a copy of its merge.
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.setTimeout(30000);

const conversations = [{
  conversationId: "c1", unreadCount: 0, lastMessage: "earlier line",
  user: { id: "buyer_1", name: "Salma Adel", isOnline: true },
  seller: { id: "seller_1", name: "Nour Textiles" },
}];
const socket: any = { readyState: 1, send: jest.fn(), onmessage: null };
const seller = { seller: { id: "seller_1", name: "Nour Textiles" } };
const context = { ws: socket, wsReady: true };
const params = { get: () => "c1" };
const router = { push: jest.fn() };

// What the history endpoint returns, newest first, as the page expects it.
let serverMessages: any[] = [];
const axiosGet = jest.fn(async (url: string) => {
  if (url.startsWith("/chatting/api/get-seller-messages/")) {
    return { data: { messages: serverMessages.map((m) => ({ ...m })), hasMore: false, nextCursor: null } };
  }
  if (url.includes("get-seller-conversations")) return { data: { conversations } };
  return { data: {} };
});

jest.mock("next/navigation", () => ({ useSearchParams: () => params, useRouter: () => router }));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({ __esModule: true, default: () => seller }));
jest.mock("apps/seller-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
(HTMLElement.prototype as any).scrollIntoView = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => (axiosGet as any)(...args), delete: jest.fn() },
}));
jest.mock("apps/seller-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  default: ({ message, setMessage, onSendMessage }: any) => (
    <form onSubmit={onSendMessage}>
      <input aria-label="Draft" value={message} onChange={(e) => setMessage(e.target.value)} />
      <button type="submit">Send text</button>
    </form>
  ),
}));

import SellerInbox from "../../apps/seller-ui/src/app/(routes)/dashboard/inbox/page";

const settled = { id: "m0", content: "earlier line", senderType: "seller", senderId: "seller_1", createdAt: "2026-12-09T10:00:00.000Z" };
const rowsInThread = () => Array.from(document.querySelectorAll("[data-message-id]")) as HTMLElement[];
const rowsWith = (text: string) => rowsInThread().filter((row) => (row.textContent || "").includes(text));

let client: QueryClient;

beforeEach(() => {
  jest.clearAllMocks();
  serverMessages = [settled];
  socket.readyState = 1;
  // The socket takes every frame and answers none of them.
  socket.send.mockImplementation(() => {});
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => { cleanup(); client.clear(); });

const renderInbox = () =>
  render(
    <QueryClientProvider client={client}>
      <SellerInbox />
    </QueryClientProvider>
  );

it("drops a failed bubble once the refetch brings back the row it became, and keeps the one that never landed", async () => {
  renderInbox();
  await waitFor(() => expect(rowsWith("earlier line").length).toBe(1));

  const draft = () => screen.getByLabelText("Draft") as HTMLInputElement;
  fireEvent.change(draft(), { target: { value: "stored but unacknowledged" } });
  fireEvent.click(screen.getByText("Send text"));
  fireEvent.change(draft(), { target: { value: "lost completely" } });
  fireEvent.click(screen.getByText("Send text"));

  // Both bubbles are on screen and unconfirmed.
  const cached = client.getQueryData<any[]>(["messages", "c1"]) ?? [];
  const storedBubble = cached.find((m) => m.content === "stored but unacknowledged");
  expect(storedBubble.isOptimistic).toBe(true);

  // The service stored the first one; its echo never arrives because the socket
  // dropped between the write and the frame.
  serverMessages = [
    { id: "m1", content: "stored but unacknowledged", senderType: "seller", senderId: "seller_1", createdAt: storedBubble.createdAt },
    settled,
  ];

  // The window closes with no answer, so both bubbles are marked failed.
  await waitFor(() => expect(screen.getAllByText("Not sent. Tap to retry.").length).toBe(2), { timeout: 13000 });

  // The socket comes back and the thread refetches, exactly as the reconnect does.
  await act(async () => {
    await client.refetchQueries({ queryKey: ["messages", "c1"], exact: true });
  });

  // One row for the stored message, the server's, and one failure line - on the
  // message that really was lost.
  const storedRows = rowsWith("stored but unacknowledged");
  expect(storedRows.length).toBe(1);
  expect(storedRows[0].getAttribute("data-message-id")).toBe("m1");
  expect(storedRows[0].textContent || "").not.toContain("Not sent");

  const lostRows = rowsWith("lost completely");
  expect(lostRows.length).toBe(1);
  expect(lostRows[0].textContent || "").toContain("Not sent. Tap to retry.");

  expect(screen.getAllByText("Not sent. Tap to retry.").length).toBe(1);
});
