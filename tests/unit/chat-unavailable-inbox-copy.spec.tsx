/** @jest-environment jsdom */
// The two sentences must not collapse into one. A build with no chat endpoint is a fact about
// the build: nothing was tried, so nothing failed. A build that has one and cannot reach the
// server is reconnecting, and that sentence stays for it.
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
let context: any = { ws: socket, wsReady: false };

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
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { delete: jest.fn() } }));
(HTMLElement.prototype as any).scrollIntoView = jest.fn();

const input = ({ message, setMessage, onSendMessage }: any) => (
  <form onSubmit={onSendMessage}>
    <input aria-label="Draft" value={message} onChange={(e) => setMessage(e.target.value)} />
    <button type="submit">Send text</button>
  </form>
);
jest.mock("apps/user-ui/src/shared/components/chats/chatinput", () => ({ __esModule: true, default: (props: any) => input(props) }));
jest.mock("apps/seller-ui/src/shared/components/chats/chatinput", () => ({ __esModule: true, default: (props: any) => input(props) }));

import BuyerInbox from "../../apps/user-ui/src/app/(routes)/inbox/page";
import SellerInbox from "../../apps/seller-ui/src/app/(routes)/dashboard/inbox/page";

afterEach(() => { cleanup(); messages.length = 0; context = { ws: socket, wsReady: false }; });

for (const [side, Inbox] of [["buyer", BuyerInbox], ["seller", SellerInbox]] as const) {
  it(`${side} says chat is not available on a build with no endpoint, and does not claim a send failed`, () => {
    context = { ws: null, wsReady: false, chatAvailable: false };
    render(<Inbox />);

    expect(screen.getByText(/Chat is not available on this build/)).toBeTruthy();
    expect(screen.queryByText(/Chat is reconnecting/)).toBeNull();
    // Presence is the same claim one line up: "may be out of date" says a live thing is stale,
    // and on a build with no socket there is no presence to be stale about.
    expect(screen.getByText(/Online status is not available on this build/)).toBeTruthy();
    expect(screen.queryByText(/Online status may be out of date/)).toBeNull();

    fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByText("Send text"));

    expect(screen.getByText(/Chat is not available on this build, so nothing was sent/)).toBeTruthy();
    expect(screen.queryByText(/Your message was not sent/)).toBeNull();
    expect((screen.getByLabelText("Draft") as HTMLInputElement).value).toBe("keep this draft");
    expect(socket.send).not.toHaveBeenCalled();
    expect(client.setQueryData).not.toHaveBeenCalled();
  });

  it(`${side} still says reconnecting on a build that has an endpoint and cannot reach it`, () => {
    context = { ws: null, wsReady: false, chatAvailable: true };
    render(<Inbox />);

    expect(screen.getByText(/Chat is reconnecting/)).toBeTruthy();
    expect(screen.queryByText(/Chat is not available on this build/)).toBeNull();

    fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByText("Send text"));
    expect(screen.getByText(/Your message was not sent/)).toBeTruthy();
  });
}
