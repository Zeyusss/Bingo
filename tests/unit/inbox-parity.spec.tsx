/** @jest-environment jsdom */
// Rows 114 and 204, and the visible stale state both inboxes were missing.
//
// The seller inbox asked the server for page 1 of a thread and threw away the
// `hasMore` flag, so in a thread of fourteen the eleventh-oldest message could
// not be reached at all. After a socket drop the open thread kept showing what
// it had and never asked again, so a message stored during the gap never
// appeared - and nothing on the page said the thread might be out of date,
// while the header went on saying "Online" beside a reconnect banner.
//
// These render the real pages and assert what is on the screen and what the
// page asked the server for. Each assertion is pinned by a mutation named in
// the PR body; a helper test would pass with the wiring deleted.
//
// The last group is row 201 the other way round: the strip's Reload brought the
// missed message on screen and left the badge counting it, because the marking
// pass is guarded by markedAsSeenConversations and the visit had already spent
// that mark. The badge and the thread have to agree the moment the message lands.
import React from "react";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

const chat = {
  conversationId: "c1",
  unreadCount: 0,
  lastMessage: "previous",
  seller: { id: "s1", name: "Seller", isOnline: true, lastSeenAt: null },
  user: { id: "u1", name: "Buyer", isOnline: true, lastSeenAt: null },
};
// The server's unseen set for this conversation - the keys its badge counts.
// A MARK_AS_SEEN frame removes the keys it names, which is how the real one
// clears a badge, and the count the conversation list answers with is what is
// left. A mock that let the page clear the count on its own would accept a mark
// that named the wrong messages, or none at all.
const unseen = new Set<string>();
// Two conversations in the sidebar, so a case can open the second one: the
// thread area only renders once the open thread is found in this list.
const secondChat = {
  conversationId: "c2",
  unreadCount: 0,
  lastMessage: "previous",
  seller: { id: "s1", name: "Seller", isOnline: true, lastSeenAt: null },
  user: { id: "u2", name: "Second Buyer", isOnline: true, lastSeenAt: null },
};
const conversationsFor = () => [
  { ...chat, unreadCount: unseen.size },
  { ...secondChat },
];

// Messages the server stored while the socket was down. Newest first, the way
// the endpoint returns them.
let missed: any[] = [];

// Fourteen messages, newest first as the endpoint returns them: ten on page 1,
// four on page 2. Page 1 alone is the row-114 bug.
const all = Array.from({ length: 14 }, (_, index) => 14 - index).map((n) => ({
  id: `m${n}`,
  content: `message ${n}`,
  senderType: n % 2 === 0 ? "user" : "seller",
  senderId: n % 2 === 0 ? "u1" : "s1",
  seen: true,
  createdAt: `2026-12-06T09:${String(n).padStart(2, "0")}:00.000Z`,
}));

const EMPTY: any[] = [];
const store = new Map<string, any>();
// The options each query was last rendered with, by query key.
const queryOptions = new Map<string, any>();
// Each query's status, because a refetch that fails is not a refetch that
// worked: TanStack Query 5 resolves the invalidation either way and leaves the
// old data in the cache with status "error", and the pages now read that before
// they take a line down.
const status = new Map<string, string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const keyOf = (queryKey: any) => JSON.stringify(queryKey);
const setData = (key: string, value: any) => {
  store.set(key, value);
  status.set(key, "success");
  notify();
};
// The next refetch of the open thread fails, the way a dropped network does.
let failMessagesRefetch = false;

const socket: any = { readyState: 3, send: jest.fn(), onmessage: null };
const context: any = { ws: socket, wsReady: false };

const client = {
  setQueryData: jest.fn((queryKey: any, updater: any) => {
    const key = keyOf(queryKey);
    const previous = store.get(key) ?? [];
    setData(key, typeof updater === "function" ? updater(previous) : updater);
  }),
  getQueryData: jest.fn((queryKey: any) => store.get(keyOf(queryKey))),
  getQueryState: jest.fn((queryKey: any) => {
    const key = keyOf(queryKey);
    if (!status.has(key)) return undefined;
    return { status: status.get(key), data: store.get(key) };
  }),
  // react-query refetches what it invalidates, so the mock does too: the page's
  // own answer comes back into the cache. A mock that only resolved would let a
  // test claim a reload brought a message in when nothing was fetched.
  invalidateQueries: jest.fn(async (filters: any) => {
    const key = keyOf(filters?.queryKey);
    if (key === keyOf(["messages", "c1"])) {
      if (failMessagesRefetch) {
        // The same shape the real client leaves behind: resolved, no new data,
        // and a query that says it is in error.
        status.set(key, "error");
        notify();
        return;
      }
      // The mock's return is a union of both endpoints' shapes, and this branch is the
      // messages one - narrowed here rather than by widening the mock, so a case that
      // reads conversations still gets the compiler's help on its own shape.
      const res = (await get("/chatting/api/get-messages/c1?page=1")) as {
        data: { messages: typeof all };
      };
      setData(key, [...res.data.messages].reverse());
      return;
    }
    if (key === keyOf(["conversations"])) {
      setData(key, conversationsFor());
    }
  }),
};

// A page of a thread, served the way the endpoint serves it: by cursor when the
// client sends one, by number otherwise. The cursor is `createdAt|id` of the
// last row the reader has, and the next page starts after it - so a row that
// arrives mid-read cannot shift the window.
const pageOf = (
  rows: any[],
  url: string,
  { prefix = [] as any[], overlap = false } = {},
) => {
  const cursor = /cursor=([^&]+)/.exec(url)?.[1];
  const page = Number(/page=(\d+)/.exec(url)?.[1] ?? 1);
  let start: number;
  if (cursor) {
    const decoded = decodeURIComponent(cursor);
    const index = rows.findIndex((row) => row.id === decoded.slice(decoded.indexOf("|") + 1));
    start = index < 0 ? 0 : index + 1;
  } else {
    start = (page - 1) * 10;
  }
  const window = rows.slice(start, start + 10);
  const hasMore = start + 10 < rows.length;
  const last = window[window.length - 1];
  // Page one can carry rows the socket brought in first, and an older page can
  // be made to repeat a row page one already carried - the two shapes a served
  // page has that are not simply a slice.
  const messages = !cursor && page === 1
    ? [...prefix, ...window]
    : overlap && start > 0
      ? [rows[start - 1], ...window]
      : window;
  return {
    messages,
    hasMore,
    nextCursor: hasMore && last ? `${last.createdAt}|${last.id}` : null,
  };
};

const get = jest.fn(async (url: string) => {
  if (url.includes("get-user-conversations") || url.includes("get-seller-conversations")) {
    return { data: { conversations: conversationsFor() } };
  }
  // A second thread, so a case can open one, page back on it, and open the
  // other. Two pages, the way the endpoint serves a thread of twelve.
  if (url.includes("/c2")) {
    return { data: pageOf(second, url) };
  }
  return { data: pageOf(all, url, { prefix: missed, overlap: pageTwoOverlaps }) };
});

const second = Array.from({ length: 12 }, (_, index) => 12 - index).map((n) => ({
  id: `b${n}`,
  content: `thread two ${n}`,
  senderType: n % 2 === 0 ? "user" : "seller",
  senderId: n % 2 === 0 ? "u2" : "s1",
  seen: true,
  createdAt: `2026-12-06T08:${String(n).padStart(2, "0")}:00.000Z`,
}));
let pageTwoOverlaps = false;

// Which thread is open. A thread switch is a rerender with this changed, the
// same way clicking a conversation in the sidebar changes the query string.
let openConversation = "c1";
jest.mock("next/navigation", () => ({
  useSearchParams: () => ({ get: () => openConversation }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: () => client,
  // A stand-in that still runs the page's queryFn, because the page's page
  // number and hasMore flag are set from inside it. A mock that just handed
  // back data would leave those at their initial values and prove nothing.
  useQuery: (options: any) => {
    const key = JSON.stringify(options?.queryKey);
    // Kept so a case can ask what the page told react-query to do on the
    // browser's online event instead of assuming it.
    queryOptions.set(key, options);
    const [, force] = React.useState(0);
    React.useEffect(() => {
      const listener = () => force((n) => n + 1);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }, []);
    React.useEffect(() => {
      if (options?.enabled === false || !options?.queryFn) return;
      // A thread already in the cache is not fetched again when it is reopened:
      // the page's staleTime is two minutes, and a switch of thread is not an
      // invalidation. A mock that refetched anyway would reset the pager on
      // every switch and hide the defect these cases are about.
      if (store.has(key)) return;
      let live = true;
      void Promise.resolve(options.queryFn()).then((value: any) => {
        if (!live) return;
        setData(key, value);
      });
      return () => {
        live = false;
      };
    }, [key, options?.enabled]);
    // One stable empty array, not a fresh one per render: the pages keep the
    // conversation list in state behind an effect keyed on it, and a new array
    // identity every render is an infinite loop rather than a test.
    return { data: store.has(key) ? store.get(key) : EMPTY, isLoading: false };
  },
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({
  __esModule: true,
  default: () => ({ user: { id: "u1" } }),
}));
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({
  __esModule: true,
  default: () => ({ seller: { id: "s1" } }),
}));
jest.mock("apps/user-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
jest.mock("apps/seller-ui/src/context/web-socket-context", () => ({ useWebSocket: () => context }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: (...a: any[]) => get(...(a as [string])) } }));
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: (...a: any[]) => get(...(a as [string])) } }));
jest.mock("apps/user-ui/src/utils/protected", () => ({ isProtected: {} }));
jest.mock("apps/user-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  // The real composer owns the draft and calls the page's handlers, so the mock
  // does too: a bare div would let a send case pass without ever producing a
  // draft to send or a click to send it with.
  default: ({ message, setMessage, onSendMessage, onSendImage }: any) => (
    <div data-testid="chat-input">
      <input
        aria-label="draft"
        value={message}
        onChange={(event) => setMessage(event.target.value)}
      />
      <button onClick={() => onSendMessage({ preventDefault() {} })}>send</button>
      <button onClick={() => onSendImage?.("http://img.example/x.png")}>send-image</button>
    </div>
  ),
}));
jest.mock("apps/seller-ui/src/shared/components/chats/chatinput", () => ({
  __esModule: true,
  default: ({ message, setMessage, onSendMessage, onSendImage }: any) => (
    <div data-testid="chat-input">
      <input
        aria-label="draft"
        value={message}
        onChange={(event) => setMessage(event.target.value)}
      />
      <button onClick={() => onSendMessage({ preventDefault() {} })}>send</button>
      <button onClick={() => onSendImage?.("http://img.example/x.png")}>send-image</button>
    </div>
  ),
}));

import BuyerInbox from "../../apps/user-ui/src/app/(routes)/inbox/page";
import SellerInbox from "../../apps/seller-ui/src/app/(routes)/dashboard/inbox/page";

// jsdom has no layout: the pages scroll the thread into view, which is real
// behaviour and not what these cases are about - except where a case is about
// the scroll itself. The thread writes its container's scrollTop to its
// scrollHeight, so those are pinned to a known height and every write is kept.
const scrolls: number[] = [];
beforeAll(() => {
  (Element.prototype as any).scrollIntoView = jest.fn();
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get: () => 1000,
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get: () => 100,
  });
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get: () => 0,
    set(value: number) {
      scrolls.push(value);
    },
  });
});

// A refetch is a promise chain of its own (invalidate, then the page's handler
// for what came back), so the queue is drained rather than given two turns.
const settle = async () => {
  await act(async () => {
    for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
  });
};

beforeEach(() => {
  store.clear();
  listeners.clear();
  jest.clearAllMocks();
  unseen.clear();
  status.clear();
  missed = [];
  failMessagesRefetch = false;
  openConversation = "c1";
  pageTwoOverlaps = false;
  scrolls.length = 0;
  socket.readyState = WebSocket.CLOSED;
  socket.send = jest.fn();
  context.wsReady = false;
});
afterEach(() => {
  cleanup();
  // A case that steps timers puts the real ones back even if it failed.
  jest.useRealTimers();
});

describe("row 114: the seller inbox can reach messages older than the first page", () => {
  it("offers the pager and loads the older page when it is clicked", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<SellerInbox />);
    await settle();

    // Page 1 only: the ten newest are on screen and the eleventh is not.
    expect(screen.getByText("message 14")).toBeTruthy();
    expect(screen.queryByText("message 4")).toBeNull();

    const pager = await screen.findByText("Load Previous Messages");
    fireEvent.click(pager);
    await settle();

    expect(get).toHaveBeenCalledWith("/chatting/api/get-seller-messages/c1?page=2");
    // The older page is on the screen, above what was already there.
    expect(screen.getByText("message 4")).toBeTruthy();
    expect(screen.getByText("message 1")).toBeTruthy();
    expect(screen.getByText("message 14")).toBeTruthy();
    // Page 2 is the last page, so the control goes away rather than offering a
    // third fetch that would come back empty.
    expect(screen.queryByText("Load Previous Messages")).toBeNull();
  });

  it("does not load the same page twice when the pager is clicked twice", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<SellerInbox />);
    await settle();

    const pager = await screen.findByText("Load Previous Messages");
    // Two clicks before the first response lands: both would read the same page
    // number and prepend the same page, so every older message shows twice.
    fireEvent.click(pager);
    fireEvent.click(pager);
    await settle();

    expect(
      get.mock.calls.filter(([url]) => url === "/chatting/api/get-seller-messages/c1?page=2"),
    ).toHaveLength(1);
    expect(screen.getAllByText("message 4")).toHaveLength(1);
    expect(screen.getAllByText("message 1")).toHaveLength(1);
  });
});

describe("row 204 meets row 114: a reader who paged back keeps their pages", () => {
  for (const [side, Inbox] of [
    ["buyer", BuyerInbox],
    ["seller", SellerInbox],
  ] as const) {
    it(`${side} keeps the pages and says so, instead of silently refetching page one`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = true;
      const { rerender } = render(<Inbox />);
      await settle();

      fireEvent.click(await screen.findByText("Load Previous Messages"));
      await settle();
      // The newest and the oldest are both on screen.
      expect(screen.getByText("message 1")).toBeTruthy();
      expect(screen.getByText("message 14")).toBeTruthy();

      // The socket blips and comes back. Re-reading page one here would drop the
      // older rows the reader loaded and snap the thread to the newest ten, so
      // the refetch is skipped - and the line says so, because the reconnect
      // banner going away would otherwise claim the thread is current.
      context.wsReady = false;
      rerender(<Inbox />);
      await settle();
      context.wsReady = true;
      rerender(<Inbox />);
      await settle();

      expect(client.invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["messages", "c1"] });
      expect(screen.getByText("message 1")).toBeTruthy();
      expect(screen.getByText("message 14")).toBeTruthy();
      expect(
        screen.getByText("New messages may have arrived while you were reading older ones."),
      ).toBeTruthy();
    });

    it(`${side} clears the line by reloading the thread`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = true;
      const { rerender } = render(<Inbox />);
      await settle();
      fireEvent.click(await screen.findByText("Load Previous Messages"));
      await settle();

      context.wsReady = false;
      rerender(<Inbox />);
      await settle();
      context.wsReady = true;
      rerender(<Inbox />);
      await settle();
      expect(
        screen.getByText("New messages may have arrived while you were reading older ones."),
      ).toBeTruthy();

      fireEvent.click(screen.getByText("Reload to see them"));
      await settle();

      // The reload is exactly the refetch the reconnect skipped: page one.
      expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["messages", "c1"] });
      expect(
        screen.queryByText("New messages may have arrived while you were reading older ones."),
      ).toBeNull();
    });
  }
});

describe("the visible stale state, on both inboxes", () => {
  for (const [side, Inbox] of [
    ["buyer", BuyerInbox],
    ["seller", SellerInbox],
  ] as const) {
    it(`${side} says the thread may be out of date while the socket is down, and not after`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = false;
      const { rerender } = render(<Inbox />);
      await settle();

      expect(
        screen.getByText("Chat is reconnecting. Messages may be out of date until it reconnects."),
      ).toBeTruthy();
      // The header cannot know the other side is online while our own socket is
      // down, so it stops claiming it.
      expect(screen.getByText("Online status may be out of date")).toBeTruthy();
      expect(screen.queryByText("Online")).toBeNull();

      context.wsReady = true;
      rerender(<Inbox />);
      await settle();

      expect(
        screen.queryByText("Chat is reconnecting. Messages may be out of date until it reconnects."),
      ).toBeNull();
      expect(screen.getByText("Online")).toBeTruthy();
      expect(screen.queryByText("Online status may be out of date")).toBeNull();
    });

    // The invalidation is the wiring this pins: react-query owns whether the
    // refetch lands, and this page's job is to ask for it at the right moment.
    it(`${side} asks for the open thread to be invalidated when the socket comes back after a close it saw`, async () => {
      socket.readyState = WebSocket.OPEN;
      // Ready on mount: a hard load must not refetch a thread it just fetched.
      context.wsReady = true;
      const { rerender } = render(<Inbox />);
      await settle();
      expect(client.invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: ["messages", "c1"],
      });

      // The socket drops, then returns: everything sent in that window is gone.
      context.wsReady = false;
      rerender(<Inbox />);
      await settle();
      expect(client.invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: ["messages", "c1"],
      });

      context.wsReady = true;
      rerender(<Inbox />);
      await settle();

      expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["messages", "c1"] });
      expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["conversations"] });
    });

    it(`${side} survives a socket that throws on send`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = true;
      socket.send = jest.fn(() => {
        throw new Error("socket is connecting");
      });
      render(<Inbox />);
      await settle();

      // Opening the thread sends MARK_AS_SEEN. A socket that is OPEN at the
      // check and gone at the call must not take the page down with it.
      // The sidebar row is the other person's name: the buyer sees "Seller".
      // Both the row and the header carry it, so the row is taken by position.
      const row = side === "buyer" ? "Seller" : "Buyer";
      expect(() => fireEvent.click(screen.getAllByText(row)[0])).not.toThrow();
      await settle();
      expect(screen.getByText("Messages")).toBeTruthy();
    });
  }
});

// The state the strip exists for: a reader who paged back, a message that
// arrived while the socket was down, and the conversation list counting it.
const pagedBackWithAMissedMessage = async (side: "buyer" | "seller", Inbox: any) => {
  socket.readyState = WebSocket.OPEN;
  context.wsReady = true;
  // The mock server clears what it is told was seen, so the conversation list
  // answers the way the real one would after the frame.
  socket.send = jest.fn((frame: string) => {
    const parsed = JSON.parse(frame);
    if (parsed.type !== "MARK_AS_SEEN") return;
    parsed.seenMessageKeys.forEach((key: string) => unseen.delete(key));
  });
  const view = render(<Inbox />);
  await settle();

  // The reader pages back, which spends this visit's one mark for the thread.
  fireEvent.click(await screen.findByText("Load Previous Messages"));
  await settle();
  expect(screen.getByText("message 1")).toBeTruthy();

  const missedSender = side === "buyer" ? "seller" : "user";
  const missedSenderId = side === "buyer" ? "s1" : "u1";
  const missedKey = `${missedSender}:${missedSenderId}:2026-12-06T10:15:00.000Z`;
  missed = [
    {
      id: "m15",
      content: "message 15",
      senderType: missedSender,
      senderId: missedSenderId,
      seen: false,
      createdAt: "2026-12-06T10:15:00.000Z",
    },
  ];
  unseen.add(missedKey);

  context.wsReady = false;
  view.rerender(<Inbox />);
  await settle();
  context.wsReady = true;
  view.rerender(<Inbox />);
  await settle();

  // Paged back, so the thread was not refetched: the strip says so, and the
  // badge counts a message that is not on screen. Both are true here.
  expect(
    screen.getByText("New messages may have arrived while you were reading older ones."),
  ).toBeTruthy();
  expect(screen.getByText("1")).toBeTruthy();
  return { missedKey };
};

const marks = () =>
  socket.send.mock.calls
    .map(([frame]: [string]) => JSON.parse(frame))
    .filter((frame: any) => frame.type === "MARK_AS_SEEN");

const LINE = "New messages may have arrived while you were reading older ones.";

describe("row 201, the other way round: the reload clears the badge on the message it brings in", () => {
  for (const [side, Inbox] of [
    ["buyer", BuyerInbox],
    ["seller", SellerInbox],
  ] as const) {
    it(`${side} marks the thread it just reloaded, so the badge and the thread agree`, async () => {
      const { missedKey } = await pagedBackWithAMissedMessage(side, Inbox);

      fireEvent.click(screen.getByText("Reload to see them"));
      await settle();

      // The message is on screen now, so the badge counting it must be gone -
      // without switching threads and coming back, which is the only thing that
      // cleared it before this change.
      expect(screen.getByText("message 15")).toBeTruthy();
      expect(screen.queryByText("1")).toBeNull();

      // And it went because the thread was marked for what the reload loaded:
      // the frame names the message the reader is now looking at.
      const sent = marks();
      expect(sent.length).toBeGreaterThan(0);
      expect(sent[sent.length - 1].seenMessageKeys).toContain(missedKey);
    });

    it(`${side} keeps the line up when the reload's refetch fails, and marks nothing`, async () => {
      // Fake timers from the start of the case, so every scroll this page
      // schedules is one this case steps rather than one it waits out. The
      // seller page's opening scroll is a frame plus 50ms: stepped to completion
      // below, before the record is cleared, so nothing it scheduled is still in
      // flight when the reload's window opens. Nothing here is a race with the
      // clock.
      jest.useFakeTimers();
      const { missedKey } = await pagedBackWithAMissedMessage(side, Inbox);

      failMessagesRefetch = true;
      // Every scroll the page has asked for so far, run to completion. What is
      // left in the record after this is the reload's doing.
      await act(async () => {
        jest.advanceTimersByTime(500);
      });
      scrolls.length = 0;
      fireEvent.click(screen.getByText("Reload to see them"));
      await settle();

      // The refetch resolved with an error and the cache still holds the old
      // page: nothing was brought in, so the line has to stay. Taking it down
      // here leaves a stale thread with no line, no Reload control, and a badge
      // with nothing on screen to explain it.
      expect(screen.getByText(LINE)).toBeTruthy();
      expect(screen.getByText("Reload to see them")).toBeTruthy();
      expect(screen.queryByText("message 15")).toBeNull();
      expect(screen.getByText("1")).toBeTruthy();
      expect(marks().some((frame: any) => frame.seenMessageKeys.includes(missedKey))).toBe(false);
      // And nothing was moved: a reload that brought nothing in must not scroll
      // the thread, or the reader is taken to the bottom of the page they were
      // already looking at with the line still up. The frame and the 50ms behind
      // it are stepped, not waited for, so the assertion is about what the page
      // did rather than about how fast the machine is.
      await act(async () => {
        jest.advanceTimersByTime(80);
      });
      expect(scrolls).toHaveLength(0);
      jest.useRealTimers();

      // And the way back: the retry that does land clears the line and the badge.
      failMessagesRefetch = false;
      fireEvent.click(screen.getByText("Reload to see them"));
      await settle();

      expect(screen.getByText("message 15")).toBeTruthy();
      expect(screen.queryByText(LINE)).toBeNull();
      expect(screen.queryByText("1")).toBeNull();
    });

    it(`${side} says so when the refetch after a reconnect fails, instead of going quiet`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = true;
      const view = render(<Inbox />);
      await settle();

      // At the newest page, so the reconnect refetches the thread - and that
      // refetch fails. The banner going away would then claim a thread that was
      // never reloaded is current.
      failMessagesRefetch = true;
      context.wsReady = false;
      view.rerender(<Inbox />);
      await settle();
      context.wsReady = true;
      view.rerender(<Inbox />);
      await settle();

      expect(screen.getByText(LINE)).toBeTruthy();
      expect(screen.getByText("Reload to see them")).toBeTruthy();
      expect(
        screen.queryByText("Chat is reconnecting. Messages may be out of date until it reconnects."),
      ).toBeNull();
    });
  }

  it("seller brings the reloaded message into view, so the reader does not have to hunt for it", async () => {
    await pagedBackWithAMissedMessage("seller", SellerInbox);

    // The page scrolls on the next animation frame, then 50ms after it. Both are
    // stepped rather than waited for: a fixed sleep is a race against a slow
    // machine, and its failure mode is a false green.
    jest.useFakeTimers();
    fireEvent.click(screen.getByText("Reload to see them"));
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(80);
    });
    jest.useRealTimers();

    // The reload replaced the thread with page one, whose newest message is the
    // one the strip promised; the page takes the reader to it rather than
    // leaving them at the top of a list that no longer explains itself.
    expect(screen.getByText("message 15")).toBeTruthy();
    expect(scrolls).toContain(1000);
  });
});

// Found in review of this PR: page and hasMore were single states on the page
// rather than per thread, and they were only reset inside the messages queryFn.
// A thread already in the cache is not fetched when it is reopened, so its
// queryFn never ran and the pager kept the previous thread's numbers.
describe("paging belongs to the thread, not to the page", () => {
  it("a thread reopened from the cache keeps its own page number and its own pager", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    openConversation = "c2";
    const view = render(<SellerInbox />);
    await settle();

    // The second thread is fetched once, page one, and offers its pager.
    expect(screen.getByText("thread two 12")).toBeTruthy();
    expect(await screen.findByText("Load Previous Messages")).toBeTruthy();

    // Open the first thread and page back on it. Page two is its last page, so
    // its pager goes away.
    openConversation = "c1";
    view.rerender(<SellerInbox />);
    await settle();
    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();
    expect(screen.getByText("message 1")).toBeTruthy();
    expect(screen.queryByText("Load Previous Messages")).toBeNull();

    // Back to the second thread, still in the cache: nothing resets the pager,
    // because its queryFn does not run again. It has to come back with its own
    // numbers - page one, more to load - rather than the first thread's, which
    // would ask for page three of it (and show nothing) or hide the pager
    // altogether and make a thread with history look finished.
    openConversation = "c2";
    view.rerender(<SellerInbox />);
    await settle();
    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();

    expect(get).toHaveBeenCalledWith("/chatting/api/get-seller-messages/c2?page=2");
    expect(get).not.toHaveBeenCalledWith("/chatting/api/get-seller-messages/c2?page=3");
    expect(screen.getByText("thread two 1")).toBeTruthy();
    expect(screen.getByText("thread two 2")).toBeTruthy();
  });

  it("a thread whose page one was never fetched here draws no pager and asks for nothing", async () => {
    // The narrower version of the same worry: a thread in the cache without a
    // page-one fetch would have no paging record, so `hasMore` falls back to
    // false and the pager is not drawn. That is the safe direction: no pager
    // hides history, while a pager on a thread whose history was never counted
    // fetches a page that may not exist. It is pinned here because the fallback
    // is what stops a thread asking for page two of a page one it never loaded.
    //
    // No cache entry exists without a record today: the only writers of a
    // messages entry are that thread's own queryFn (which writes the record in
    // the same call) and setQueryData on the open thread (which has one). This
    // case holds the fallback in place for the day that changes.
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    openConversation = "c2";
    setData(keyOf(["messages", "c2"]), second.slice(0, 10));
    render(<BuyerInbox />);
    await settle();

    expect(screen.getByText("thread two 12")).toBeTruthy();
    expect(screen.queryByText("Load Previous Messages")).toBeNull();
    const urls = get.mock.calls.map(([url]: any[]) => url);
    expect(urls.filter((url: string) => url.includes("/get-messages/c2?cursor="))).toEqual([]);
  });

  it("an older page that repeats a row already on screen draws one bubble", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    pageTwoOverlaps = true;
    render(<SellerInbox />);
    await settle();
    expect(screen.getAllByText("message 5")).toHaveLength(1);

    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();

    // Page two carried message 5 again. The socket path drops a frame whose id
    // it already has; prepending a page has to do the same, or the thread shows
    // the row twice.
    expect(screen.getAllByText("message 5")).toHaveLength(1);
    expect(screen.getByText("message 1")).toBeTruthy();
  });
});

// Row 1402: the mark path already guards its ws.send, and the two sends that
// carry a message used to wrap theirs in a try/catch. That catch could not fire
// on the arm it described - WebSocket.send only throws while the socket is
// CONNECTING, and on CLOSING or CLOSED it discards the data without a word - so
// a send the server never answered left the bubble looking sent, the composer
// empty and nobody told. The window on the bubble is what settles that now: the
// words stay on the bubble, marked, with the failure line attached to it.
describe("a send the socket takes and never answers keeps its words on the bubble", () => {
  for (const [label, click, bubble] of [
    ["message", "send", "hello there"],
    ["image", "send-image", "http://img.example/x.png"],
  ] as const) {
    it(`${label}: marks the bubble instead of losing the send`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = true;
      // The socket takes the frame and answers nothing.
      socket.send = jest.fn();
      jest.useFakeTimers();
      render(<SellerInbox />);
      await settle();

      fireEvent.click(screen.getAllByText("Buyer")[0]);
      await settle();

      if (label === "message") {
        fireEvent.change(screen.getByLabelText("draft"), { target: { value: "hello there" } });
      }
      fireEvent.click(screen.getByText(click));
      await settle();

      // While the window is open nothing is claimed either way.
      expect(screen.queryByText("Not sent. Tap to retry.")).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(10000);
      });
      await settle();

      // The bubble is still in the thread, wearing its failure, with the words
      // still on it - and the composer was not refilled, so there is no second
      // copy of the message for the seller to send by accident.
      expect(screen.getByText("Not sent. Tap to retry.")).toBeTruthy();
      if (label === "message") {
        // The sidebar's last line carries the same words, so the row is what is
        // checked, not the text anywhere on the page.
        const rows = Array.from(document.querySelectorAll("[data-message-id]"));
        expect(rows.some((row) => (row.textContent || "").includes("hello there"))).toBe(true);
      } else {
        expect(document.querySelector(`img[src="${bubble}"]`)).toBeTruthy();
      }
      expect((screen.getByLabelText("draft") as HTMLInputElement).value).toBe("");
      jest.useRealTimers();
    });
  }
});

// Row 294: the buyer's pager had the same single-state shape the seller's had
// before #544 - one `page` and one `hasMore` for the whole page, reset only
// inside the messages queryFn - so a thread reopened from the cache kept the
// previous thread's numbers, and a send cleared the badge for every page the
// reader had paged back through.
// What react-query does when the browser comes back online: it refetches every
// active query whose options allow it. This reads the page's own option, so a
// page that forgets to switch it off fails the cases below instead of passing on
// the harness's assumption about what a reconnect does.
const reconnectRefetch = async () => {
  for (const [key, options] of queryOptions) {
    if (!key.startsWith('["messages"')) continue;
    if (options?.refetchOnReconnect === false) continue;
    setData(key, await options.queryFn());
  }
  await settle();
};

const markedKeys = () =>
  socket.send.mock.calls
    .map(([body]: any[]) => JSON.parse(body))
    .filter((frame: any) => frame.type === "MARK_AS_SEEN")
    .flatMap((frame: any) => frame.seenMessageKeys);

describe("row 294: the buyer pager belongs to the thread, not to the page", () => {
  it("a thread reopened from the cache keeps its own page number and its own pager", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    openConversation = "c2";
    const view = render(<BuyerInbox />);
    await settle();

    expect(screen.getByText("thread two 12")).toBeTruthy();
    expect(await screen.findByText("Load Previous Messages")).toBeTruthy();

    // Page back on the first thread, to its last page: its pager goes away.
    openConversation = "c1";
    view.rerender(<BuyerInbox />);
    await settle();
    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();
    expect(screen.getByText("message 1")).toBeTruthy();
    expect(screen.queryByText("Load Previous Messages")).toBeNull();

    // Back to the second thread, still in the cache, so nothing resets the
    // pager: it has to come back with its own numbers rather than the first
    // thread's, which would ask for page three of it or hide the pager.
    openConversation = "c2";
    view.rerender(<BuyerInbox />);
    await settle();
    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();

    // The older-page request carries the cursor of the row this thread's page one
    // ended on - its own, not the first thread's. That is the whole point of the
    // per-thread record: a cursor taken from the other thread asks for a slice
    // of history this thread does not have.
    const urls = get.mock.calls.map(([url]: any[]) => url);
    const olderPageRequests = urls.filter((url: string) =>
      url.includes("/get-messages/c2?cursor="),
    );
    expect(olderPageRequests).toHaveLength(1);
    const cursorId = decodeURIComponent(olderPageRequests[0].split("cursor=")[1]).split("|")[1];
    expect(cursorId).toBe(second[9].id);
    expect(screen.getByText("thread two 1")).toBeTruthy();
    expect(screen.getByText("thread two 2")).toBeTruthy();
  });

  it("opening a thread paged back marks its page one, not every page in the cache", async () => {
    // The one call site that named the whole cached thread: selecting a
    // conversation from the sidebar marked every page the reader had loaded in
    // this session. Harmless in the sense that those pages were already marked
    // when they loaded, but it is the same shape as the bug this row is about,
    // and the next person copies the call site rather than the rule.
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();

    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();
    expect(screen.getByText("message 1")).toBeTruthy();

    socket.send.mockClear();
    fireEvent.click(screen.getAllByText("Seller")[0]);
    await settle();

    const keys = markedKeys();
    expect(keys).toHaveLength(5);
    expect(keys).toContain("seller:s1:2026-12-06T09:09:00.000Z");
    expect(keys).not.toContain("seller:s1:2026-12-06T09:03:00.000Z");
    expect(keys).not.toContain("seller:s1:2026-12-06T09:01:00.000Z");
  });

  it("an older page that repeats a row already on screen draws one bubble", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    pageTwoOverlaps = true;
    render(<BuyerInbox />);
    await settle();
    expect(screen.getAllByText("message 5")).toHaveLength(1);

    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();

    expect(screen.getAllByText("message 5")).toHaveLength(1);
    expect(screen.getByText("message 1")).toBeTruthy();
  });

  it("paging back does not mark the whole thread as seen", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();

    // Opening the thread marks page one - the rows it opened with.
    expect(markedKeys()).toContain("seller:s1:2026-12-06T09:09:00.000Z");

    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();

    // The composer sits on the newest page, so a send marks that page. Naming
    // the whole cache would clear the badge for rows above the fold on the page
    // the reader paged back through and never scrolled to.
    socket.send.mockClear();
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "hello" } });
    fireEvent.click(screen.getByText("send"));
    await settle();

    const keys = markedKeys();
    expect(keys).toContain("seller:s1:2026-12-06T09:09:00.000Z");
    expect(keys).not.toContain("seller:s1:2026-12-06T09:03:00.000Z");
    expect(keys).not.toContain("seller:s1:2026-12-06T09:01:00.000Z");
  });
});

// Row 301: the browser's online event is not the socket's reconnect.
//
// The buyer app refetched every query on the browser's reconnect. For the open
// thread that replaces the whole cache entry with page one, so a reader who had
// paged back lost the older rows they were reading and nothing on screen said
// so. The thread is refreshed by the page's own reconnect path instead, which
// asks first whether the reader is at the newest page.
describe("row 301: a browser reconnect does not replace a thread the reader paged back through", () => {
  it("keeps the older pages on screen and does not fetch page one again", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();

    fireEvent.click(await screen.findByText("Load Previous Messages"));
    await settle();
    expect(screen.getByText("message 1")).toBeTruthy();
    const fetchesBefore = get.mock.calls.length;

    await reconnectRefetch();

    // The rows the reader was reading are still there, and nothing was fetched
    // behind their back.
    expect(screen.getByText("message 1")).toBeTruthy();
    expect(screen.getByText("message 14")).toBeTruthy();
    expect(get.mock.calls.length).toBe(fetchesBefore);
  });

  it("leaves the refresh to the socket's reconnect path, which still refetches at the newest page", async () => {
    // The browser's event is switched off for this query, so the page's own
    // path is what has to keep working: at page one a socket reconnect refetches
    // the thread, which is the half that must not be lost with the other half.
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    const view = render(<BuyerInbox />);
    await settle();
    const fetchesBefore = get.mock.calls.length;

    await reconnectRefetch();
    expect(get.mock.calls.length).toBe(fetchesBefore);

    context.wsReady = false;
    view.rerender(<BuyerInbox />);
    await settle();
    context.wsReady = true;
    view.rerender(<BuyerInbox />);
    await settle();

    expect(get.mock.calls.length).toBeGreaterThan(fetchesBefore);
  });
});

// Row 306: "Load Previous Messages" scrolled the thread to the bottom, so the
// page the reader had just asked for landed above the viewport and the click
// read as a no-op until they scrolled up. The effect that scrolled ran on every
// change to `messages`, and paging back is a change to `messages`.
//
// jsdom has no layout, so the thread's box is given one here: a row is 100px,
// the window is 100px, and scrollTop is a number this file can read. The height
// comes from the rows actually on screen, so a page prepended above the reader
// makes the box taller the way a real one does.
describe("row 306: paging back does not move the list under the reader", () => {
  const giveTheThreadALayout = () => {
    const container = screen
      .getByText("Load Previous Messages")
      .closest('[data-testid="inbox-message-list"]') as HTMLElement;
    let scrollTop = 0;
    Object.defineProperty(container, "scrollHeight", {
      configurable: true,
      get: () => container.querySelectorAll("[data-message-id]").length * 100,
    });
    Object.defineProperty(container, "clientHeight", {
      configurable: true,
      get: () => 100,
    });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    // Each row sits 100px below the one before it, which is the offset the page
    // reads to hold the reader's row in place.
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.hasAttribute?.("data-message-id")) return 0;
        const box = this.closest('[data-testid="inbox-message-list"]');
        if (!box) return 0;
        const rows = Array.from(box.querySelectorAll("[data-message-id]"));
        return Math.max(0, rows.indexOf(this)) * 100;
      },
    });
    return container;
  };

  const appendAMessage = (id: string, content: string) => {
    const key = keyOf(["messages", "c1"]);
    setData(key, [
      ...(store.get(key) ?? []),
      {
        id,
        content,
        senderType: "seller",
        senderId: "s1",
        seen: true,
        createdAt: "2026-12-06T09:30:00.000Z",
      },
    ]);
  };

  it("keeps the row the reader was looking at in place instead of jumping to the end", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();

    const container = giveTheThreadALayout();
    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(10);

    // The reader is at the top, which is where the pager is - they had to scroll
    // up to reach the button they just pressed.
    fireEvent.scroll(container);
    expect(container.scrollTop).toBe(0);

    fireEvent.click(screen.getByText("Load Previous Messages"));
    await settle();

    expect(screen.getByText("message 4")).toBeTruthy();
    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(14);
    // Four older rows, 400px, added above the reader: the row they were looking
    // at stays under their eyes, which is scrollTop moving by exactly that.
    expect(container.scrollTop).toBe(400);
    // And not at the end, which is what the old effect did: 1400 - 100.
    expect(container.scrollTop).not.toBe(container.scrollHeight - container.clientHeight);
  });

  it("moves the reader by the rows inserted above, not by a message that arrived in the same update", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();

    const container = giveTheThreadALayout();
    fireEvent.scroll(container);
    expect(container.scrollTop).toBe(0);

    // An older page and a new message land together, which is what happens when
    // a socket frame arrives while the older page is in flight. Measuring the
    // list's height would count both and move the reader one row too far; the
    // row they were looking at moved by the four rows inserted above it, 400px.
    const key = keyOf(["messages", "c1"]);
    const current = store.get(key) ?? [];
    const older = ["m1", "m2", "m3", "m4"].map((id) => ({
      id,
      content: `message ${id.slice(1)}`,
      senderType: "seller",
      senderId: "s1",
      seen: true,
      createdAt: "2026-12-06T08:00:00.000Z",
    }));
    await act(async () => {
      setData(key, [
        ...older,
        ...current,
        {
          id: "m15",
          content: "a message that lands",
          senderType: "seller",
          senderId: "s1",
          seen: true,
          createdAt: "2026-12-06T09:30:00.000Z",
        },
      ]);
    });
    await settle();

    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(15);
    expect(container.scrollTop).toBe(400);
  });

  it("follows an arriving message only when the reader is already at the bottom", async () => {
    // The page's own scroll is a requestAnimationFrame and then a timeout, so the
    // timer queue is drained before anything is measured: an opening scroll that
    // has not run yet would be read as this case's scroll.
    const flushTimers = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    };

    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();
    await flushTimers();

    const container = giveTheThreadALayout();
    fireEvent.scroll(container);
    fireEvent.click(screen.getByText("Load Previous Messages"));
    await settle();
    await flushTimers();
    const held = container.scrollTop;
    expect(held).toBe(400);

    const scrollIntoView = (Element.prototype as any).scrollIntoView as jest.Mock;
    scrollIntoView.mockClear();

    // A message lands while they are reading history. It must not pull them to
    // the end: the same loss as the pager, from the other direction.
    jest.useFakeTimers();
    await act(async () => {
      appendAMessage("m15", "a message that lands");
    });
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(80);
    });
    jest.useRealTimers();

    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(15);
    expect(container.scrollTop).toBe(held);
    expect(scrollIntoView).not.toHaveBeenCalled();

    // The reader goes back to the newest message. From here an arriving message
    // should follow, or the thread would look dead.
    container.scrollTop = container.scrollHeight - container.clientHeight;
    fireEvent.scroll(container);

    jest.useFakeTimers();
    await act(async () => {
      appendAMessage("m16", "another one");
    });
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(80);
    });
    jest.useRealTimers();

    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(16);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("a send moves the reader, unlike a message arriving while they read", async () => {
    const flushTimers = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    };

    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<BuyerInbox />);
    await settle();
    await flushTimers();

    const container = giveTheThreadALayout();
    fireEvent.scroll(container);
    fireEvent.click(screen.getByText("Load Previous Messages"));
    await settle();
    await flushTimers();
    expect(container.scrollTop).toBe(400);

    const scrollIntoView = (Element.prototype as any).scrollIntoView as jest.Mock;
    scrollIntoView.mockClear();

    // The reader sends from inside the history they are reading. This one may
    // move them: it is their own action, and the rule that stops an arriving
    // message pulling them away is about messages they did not ask for. The
    // comments at the two calls in the page say so; this case is what holds it.
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "hello" } });
    jest.useFakeTimers();
    fireEvent.click(screen.getByText("send"));
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(80);
    });
    jest.useRealTimers();

    expect(scrollIntoView).toHaveBeenCalled();
  });
});

describe("row 341: an arriving message moves the seller's list only when they are at the bottom", () => {
  // The seller page scrolled from the socket handler, unconditionally, and its
  // own effect was keyed on `message.length` - the draft string - so it never
  // fired for a message arriving. Two defects in one place: the list did not
  // follow a message for a reader at the bottom except by the handler's
  // unconditional jump, and that same jump pulled a reader who had paged back
  // away from what they were reading. These cases drive the socket, which is the
  // path both defects lived on.
  const giveTheThreadALayout = () => {
    const container = screen
      .getByText("Load Previous Messages")
      .closest('[data-testid="inbox-message-list"]') as HTMLElement;
    let scrollTop = 0;
    Object.defineProperty(container, "scrollHeight", {
      configurable: true,
      get: () => container.querySelectorAll("[data-message-id]").length * 100,
    });
    Object.defineProperty(container, "clientHeight", {
      configurable: true,
      get: () => 100,
    });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.hasAttribute?.("data-message-id")) return 0;
        const box = this.closest('[data-testid="inbox-message-list"]');
        if (!box) return 0;
        const rows = Array.from(box.querySelectorAll("[data-message-id]"));
        return Math.max(0, rows.indexOf(this)) * 100;
      },
    });
    return container;
  };

  // The opening scroll is a requestAnimationFrame and then a 50ms timeout, so a
  // timer queue drained in 10ms leaves it pending - and it lands later, on
  // whatever the case has set up by then. Long enough that it has already run.
  const flushTimers = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
  };

  const arrive = async (id: string, content: string) => {
    jest.useFakeTimers();
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "NEW_MESSAGE",
          payload: {
            id,
            conversationId: "c1",
            content,
            messageBody: content,
            senderType: "user",
            senderId: "u1",
            createdAt: "2026-12-06T09:30:00.000Z",
          },
        }),
      });
    });
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    jest.useRealTimers();
  };

  it("follows a message that arrives while the reader is at the bottom", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<SellerInbox />);
    await settle();
    await flushTimers();

    const container = giveTheThreadALayout();
    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(10);
    container.scrollTop = container.scrollHeight - container.clientHeight;
    fireEvent.scroll(container);

    await arrive("m15", "a message that lands");

    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(11);
    // The newest row is on screen: scrollTop is the end of a list that is now
    // eleven rows tall.
    expect(container.scrollTop).toBe(container.scrollHeight);
  });

  it("leaves a reader who paged back where they were", async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<SellerInbox />);
    await settle();
    await flushTimers();

    const container = giveTheThreadALayout();
    // At the top, where the pager is: they scrolled up to press it.
    container.scrollTop = 0;
    fireEvent.scroll(container);

    await arrive("m15", "a message that lands");

    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(11);
    // The message is in the list and they are still reading what they were
    // reading. The handler used to scroll here, which is the row.
    expect(container.scrollTop).toBe(0);
  });

  it("does not move the list when the seller types", async () => {
    // The old dependency was the draft's length, so every keystroke re-ran the
    // effect and pulled the reader to the bottom - a message arriving had no
    // such effect. This pins the dependency that replaced it.
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<SellerInbox />);
    await settle();
    await flushTimers();

    const container = giveTheThreadALayout();
    container.scrollTop = 0;
    fireEvent.scroll(container);

    jest.useFakeTimers();
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "hello there" } });
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    jest.useRealTimers();

    expect(container.scrollTop).toBe(0);
  });
});

// Row 119: a message row whose stored body is not text.
//
// The socket's shape check and the Kafka consumer both refuse a body that is not
// a string, so nothing writes one today. A row written before either existed, or
// by a raw write, is still returned by the read - and both inboxes called
// content.match on it, which throws and unmounts the thread. The reader lost the
// whole conversation because of one message, which is the harm this asserts
// against: the other messages stay on screen.
describe("row 119: a stored body that is not text", () => {
  it("renders the rest of the thread instead of taking the page down", async () => {
    const original = all[0];
    // The object in a string field is the point, not a slip: this is the row the read
    // returned with a body that is not text, which the message type says cannot happen
    // and a raw write still makes possible. So the type is wrong on purpose here, and
    // the directive keeps it an assertion at the site - if the row type ever starts
    // allowing an object, the compiler reports this directive as unused and the case
    // has to be looked at again rather than quietly going on passing.
    // @ts-expect-error a stored body that is not text, which is the row this asserts against
    all[0] = { ...original, content: { a: 1 } };
    try {
      render(<BuyerInbox />);
      await settle();

      // The thread is still there, with the message before the poisoned one.
      expect(screen.getByText("message 13")).toBeTruthy();
      expect(screen.getByText("message 12")).toBeTruthy();
      // And the row itself says what it is. A fix that filtered the row out
      // entirely would pass the two assertions above, which is why this one is
      // here: the row is kept, and it answers the question.
      expect(screen.getByText("This message can't be shown")).toBeTruthy();
    } finally {
      all[0] = original;
    }
  });
});

// Row 466: the seller inbox drew a bubble for every send and never told the
// server which bubble it was. Two things followed. The server had nothing but
// its own sender+millisecond fallback to dedupe on, so a seller who sent again
// after a lost ack gave the buyer the same message twice; and the echo of one
// send took every optimistic bubble in the thread off the screen, so a second
// message sent in the same breath vanished until the page refetched.
describe("row 466: a seller's send carries the id of the bubble it drew", () => {
  const openTheThread = async () => {
    socket.readyState = WebSocket.OPEN;
    context.wsReady = true;
    render(<SellerInbox />);
    await settle();
    fireEvent.click(screen.getAllByText("Buyer")[0]);
    await settle();
  };

  const sendText = async (text: string) => {
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: text } });
    fireEvent.click(screen.getByText("send"));
    await settle();
  };

  // The page also sends MARK_AS_SEEN frames over the same socket, so the frame
  // under test is picked by its body rather than by its position.
  const sentMessages = () =>
    socket.send.mock.calls
      .map((call: any[]) => JSON.parse(call[0]))
      .filter((frame: any) => typeof frame.messageBody === "string");

  const echo = async (payload: any) => {
    await act(async () => {
      socket.onmessage?.({ data: JSON.stringify({ type: "NEW_MESSAGE", payload }) });
    });
    await settle();
  };

  it("sends the clientMessageId the bubble was drawn with", async () => {
    await openTheThread();
    await sendText("hello");

    const sent = sentMessages()[0];
    expect(typeof sent.clientMessageId).toBe("string");
    expect(sent.clientMessageId).not.toHaveLength(0);
  });

  it("sends it on an image too", async () => {
    await openTheThread();
    fireEvent.click(screen.getByText("send-image"));
    await settle();

    const sent = sentMessages()[0];
    expect(typeof sent.clientMessageId).toBe("string");
    expect(sent.clientMessageId).not.toHaveLength(0);
  });

  it("settles only the bubble the echo names, so a second message stays on screen", async () => {
    await openTheThread();
    await sendText("first");
    await sendText("second");

    // Ten rows on the page plus the two bubbles this tab drew.
    const before = document.querySelectorAll("[data-message-id]").length;
    expect(before).toBe(12);

    const first = sentMessages()[0];
    await echo({
      id: "m-new",
      conversationId: "c1",
      content: "first",
      senderType: "seller",
      senderId: "s1",
      createdAt: "2026-12-06T09:40:00.000Z",
      clientMessageId: first.clientMessageId,
    });

    // One bubble became its stored row; the other is still waiting for its own
    // echo. On base the first echo took both off the screen, which is how a
    // seller lost a message they had sent from their own thread.
    expect(document.querySelector('[data-message-id="m-new"]')).toBeTruthy();
    expect(document.querySelectorAll("[data-message-id]").length).toBe(before);
  });
});

// The other half of the socket row: when the socket cannot be built at all - the URL is unset or
// not a socket URL - the page said "Chat is reconnecting" forever, which promises a reconnect that
// cannot happen. A dead chat then renders as an empty conversation, which reads as nobody having
// anything to say. The provider exposes `socketUnavailable` for exactly that state, and the surface
// says what is true: chat is unavailable and messages cannot be sent.
describe("the unavailable state, when the socket could not be built", () => {
  const UNAVAILABLE_BANNER =
    "Chat is unavailable right now. Messages cannot be sent, and this thread may be out of date.";
  const RECONNECTING_BANNER =
    "Chat is reconnecting. Messages may be out of date until it reconnects.";

  for (const [side, Inbox] of [
    ["buyer", BuyerInbox],
    ["seller", SellerInbox],
  ] as const) {
    it(`${side} says chat is unavailable rather than that it is reconnecting`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = false;
      context.socketUnavailable = true;
      render(<Inbox />);
      await settle();

      expect(screen.getByText(UNAVAILABLE_BANNER)).toBeTruthy();
      // The promise of a reconnect is the false part, so it has to be gone rather than added to.
      expect(screen.queryByText(RECONNECTING_BANNER)).toBeNull();
    });

    it(`${side} goes back to the reconnecting copy once a socket exists again`, async () => {
      socket.readyState = WebSocket.OPEN;
      context.wsReady = false;
      context.socketUnavailable = true;
      const { rerender } = render(<Inbox />);
      await settle();
      expect(screen.getByText(UNAVAILABLE_BANNER)).toBeTruthy();

      // A drop on a configured socket is a different state from a socket that was never built.
      context.socketUnavailable = false;
      rerender(<Inbox />);
      await settle();

      expect(screen.getByText(RECONNECTING_BANNER)).toBeTruthy();
      expect(screen.queryByText(UNAVAILABLE_BANNER)).toBeNull();
    });
  }

  it("does not tell the reader to try again when connected, because nothing will connect", async () => {
    socket.readyState = WebSocket.CLOSED;
    context.wsReady = false;
    context.socketUnavailable = true;
    render(<BuyerInbox />);
    await settle();

    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "hello there" } });
    fireEvent.click(screen.getByText("send"));
    await settle();

    expect(screen.getByText("Chat is unavailable right now. Your message was not sent.")).toBeTruthy();
    expect(
      screen.queryByText("Chat is reconnecting. Your message was not sent. Try again when connected."),
    ).toBeNull();
  });
});
