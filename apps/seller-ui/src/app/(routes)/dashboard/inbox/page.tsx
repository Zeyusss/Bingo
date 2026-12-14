"use client";
import React, { useCallback, useEffect, useRef, useState, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import Image from "next/image";
import ChatInput from "apps/seller-ui/src/shared/components/chats/chatinput";
import { useWebSocket } from "apps/seller-ui/src/context/web-socket-context";
import useSeller from "apps/seller-ui/src/hooks/useSeller";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { withoutUnread } from "@packages/utils/chat-badge";
import { formatTime, formatWeekday, formatDayShort } from "@packages/utils/date";

import {
  lastSettledContent,
  readSendFailure,
  splitOptimistic,
} from "@packages/utils/chat-frames";
import { isImageMessage, messageBody, messageText, UNSHOWABLE } from "@packages/utils/message-content";
import {
  incomingMessageKeys,
  seenMessageKeys,
} from "@packages/utils/chat-seen-keys";

function formatLastSeen(lastSeenAt: string | null | undefined): string {
  if (!lastSeenAt) return "Offline";
  const date = new Date(lastSeenAt);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return "Last seen just now";
  if (diffMin < 60) return `Last seen ${diffMin} minute${diffMin === 1 ? "" : "s"} ago`;
  const isToday = date.toDateString() === now.toDateString();
  const timeStr = formatTime(date);
  if (isToday) return `Last seen at ${timeStr}`;
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffDays < 7) {
    const day = formatWeekday(date);
    return `Last seen ${day} at ${timeStr}`;
  }
  const dateStr = formatDayShort(date);
  return `Last seen ${dateStr} at ${timeStr}`;
}

const ChatPageInner = () => {
  const searchParams = useSearchParams();
  const router = useRouter();
  const messageContainerRef = useRef<HTMLDivElement | null>(null);
  // Whether the reader is following the newest message, and where the list was
  // the last time it changed. Both are read by the effect that decides what to do
  // with a change to the thread - see the three cases there.
  const atBottomRef = useRef(true);
  const threadScroll = useRef<{
    conversationId: string | null;
    firstId: string | null;
    scrollHeight: number;
    firstOffsetTop: number;
  }>({ conversationId: null, firstId: null, scrollHeight: 0, firstOffsetTop: 0 });
  const { seller } = useSeller({ enabled: true });
  const conversationId = searchParams.get("conversationId");
  // `chatAvailable` is false only on a build with no usable chat endpoint.
  const { ws, wsReady, chatAvailable = true } = useWebSocket() || {};
  const queryClient = useQueryClient();

  // The badge is cleared per message, so a MARK_AS_SEEN has to name the ones on
  // screen. Nothing rendered means nothing was seen: no frame goes, and the
  // unseen set is left alone rather than cleared for the whole conversation.
  // Returns how many keys went, so a caller only records the thread as marked
  // when it actually was.
  const sendSeen = useCallback(
    (target: string, keys: string[]) => {
      if (!ws || ws.readyState !== WebSocket.OPEN || keys.length === 0) return 0;
      try {
        ws.send(
          JSON.stringify({
            type: "MARK_AS_SEEN",
            conversationId: target,
            seenMessageKeys: keys,
          })
        );
      } catch {
        // The socket can leave OPEN between the check above and this call - it
        // is closing, or the page is going away - and a throw here would take
        // down the effect or the send that asked for the mark. Nothing was
        // cleared, which is the same state as the guard returning early.
        return 0;
      }
      return keys.length;
    },
    [ws]
  );

  // What a thread has on screen, for the callers that hold the rendered list.
  const markSeen = useCallback(
    (target: string, rendered: any[]) =>
      sendSeen(target, seenMessageKeys(rendered, "seller")),
    [sendSeen]
  );

  const [chats, setChats] = useState<any[]>([]);
  // The sidebar reads what the server stored, so it guards here rather than
  // trusting every writer: a lastMessage that is not text would otherwise throw
  // in the render and take the whole inbox down. The buyer page has the same
  // guard in the same place.
  //
  // "No messages yet" belongs to a thread with nothing stored. A thread whose
  // newest body is not text does have a message, and telling the seller the
  // conversation is empty when it is not is the same lie as an empty bubble
  // (row 571) - so that case says what the bubble says.
  const previewLine = (chat: any): string => {
    const body = chat?.lastMessage;
    if (body === null || body === undefined) return "No messages yet";
    return typeof body === "string" && body !== "" ? body : UNSHOWABLE;
  };
  const [selectedChat, setSelectedChat] = useState<any | null>(null);
  const [message, setMessage] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  // A refused delete used to leave the page through window.alert, which a seller can
  // dismiss without reading and which no test can assert on. It is a line in the page
  // now, beside the send error, and it clears when the next delete is attempted or the
  // thread changes.
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // A refusal names the message it was about, and a message belongs to one thread.
  // Left in state it followed the reader into the next conversation, where the line
  // describes something that is not on screen any more. Cleared when the thread
  // changes, as well as on the next attempt and on Dismiss.
  useEffect(() => {
    setSendError(null);
    setDeleteError(null);
  }, [conversationId]);
  // Page and hasMore belong to the thread, not to the page. As single states
  // they outlived a switch of thread: open A, load an older page of A, then
  // click a thread B that is still in the cache - B is not fetched again, so the
  // queryFn that resets the pager never ran, and B's "Load Previous Messages"
  // asked for page 3 of B. B's second page never showed, and where A had no more
  // pages B drew no pager at all, so a thread with history looked finished. The
  // reconnect branch's `page === 1` read the same stale number. Keyed by
  // conversationId, each thread carries its own numbers, and a thread that was
  // never fetched falls back to the first page.
  const [threadPaging, setThreadPaging] = useState<
    Record<string, { page: number; hasMore: boolean }>
  >({});
  const paging = conversationId ? threadPaging[conversationId] : undefined;
  const page = paging?.page ?? 1;
  const hasMore = paging?.hasMore ?? false;
  // Loading belongs to the request in flight, so it names the thread that asked
  // rather than being a flag any thread can flip: a switch mid-request must not
  // leave the new thread's button spinning or disabled.
  const [loadingOlderFor, setLoadingOlderFor] = useState<string | null>(null);
  const loadingOlder = !!conversationId && loadingOlderFor === conversationId;
  // The socket is back but this thread was deliberately not refetched, because
  // the reader had paged back. Without a line saying so, the reconnect banner
  // disappearing would claim the thread is current when it is not.
  const [needsReload, setNeedsReload] = useState(false);
  const [markedAsSeenConversations, setMarkedAsSeenConversations] = useState<Set<string>>(new Set());

  const { data: messages = [] } = useQuery({
    queryKey: ["messages", conversationId],
    queryFn: async () => {
      if (!conversationId) return [];
      const res = await axiosInstance.get(
        `/chatting/api/get-seller-messages/${conversationId}?page=1`
      );
      // This fetch is the thread's page one, and the record it writes here is
      // what the pager reads when the thread is reopened from the cache without
      // being fetched again.
      setThreadPaging((prev) => ({
        ...prev,
        [conversationId]: { page: 1, hasMore: !!res.data.hasMore },
      }));
      const pageOne = res.data.messages.reverse();
      // A failed bubble is kept, because this refetch cannot know whether its
      // words reached the server: the history endpoint does not return
      // clientMessageId, so there is no id to join a bubble to a row. What it can
      // compare is what the seller sees - the content, and the instant the bubble
      // was drawn, which is the send instant and lands within a second of the
      // stored row's createdAt. A bubble whose message is in this page was stored
      // after all, with the echo lost between the write and the socket, so it
      // goes and the server row is what the thread shows. What is left stays at
      // the bottom, wearing its failure, until the seller retries it.
      const cachedThread = queryClient.getQueryData<any[]>(["messages", conversationId]) ?? [];
      const unsent = cachedThread.filter((msg: any) => {
        if (!msg?.failed) return false;
        const sentAt = Date.parse(msg?.createdAt);
        return !pageOne.some((row: any) => {
          if (row?.id === msg?.id) return true;
          if (String(row?.content ?? "") !== String(msg?.content ?? "")) return false;
          const storedAt = Date.parse(row?.createdAt);
          return (
            Number.isFinite(sentAt) &&
            Number.isFinite(storedAt) &&
            Math.abs(storedAt - sentAt) <= 1000
          );
        });
      });
      return [...pageOne, ...unsent];
    },
    enabled: !!conversationId,
    staleTime: 2 * 60 * 1000,
  });

  // Row 114: the endpoint has always answered ten at a time with a `hasMore`
  // flag, and this page asked for page 1 and threw the flag away - so in a
  // thread of fourteen the eleventh-oldest message could not be reached at all,
  // and scrolling to the top loaded nothing. The buyer inbox has had this since
  // its rebuild; this is the same shape, against the seller endpoint.
  const loadMoreMessages = async () => {
    // Two clicks before the re-render both read the same page number and
    // prepend the same page twice, so the thread shows every older message
    // doubled. The guard is a state flag rather than the button's disabled
    // attribute alone, because a click can land before React has repainted it.
    if (!conversationId || loadingOlder) return;
    const target = conversationId;
    setLoadingOlderFor(target);
    try {
      const nextPage = (threadPaging[target]?.page ?? 1) + 1;
      const res = await axiosInstance.get(
        `/chatting/api/get-seller-messages/${target}?page=${nextPage}`
      );
      const older = res.data.messages.reverse();
      queryClient.setQueryData(["messages", target], (old: any = []) => {
        // A page that arrives twice - a double click that got past the flag, a
        // retry, or a row a socket frame already brought in - must not draw a
        // second bubble. The same id check the socket path uses, kept on the
        // side that is already on screen: that row may have been updated since
        // the page was served, and the older copy would put it back.
        const rendered = new Set(old.map((msg: any) => msg.id));
        return [
          ...older.filter((msg: any) => !rendered.has(msg.id)),
          ...old,
        ];
      });
      setThreadPaging((prev) => ({
        ...prev,
        [target]: { page: nextPage, hasMore: !!res.data.hasMore },
      }));
      // This marks the page it loaded, not the rows that came into view: the
      // older messages are prepended above the fold, so the ones the reader has
      // not scrolled to are cleared too. Narrowing it would mean measuring what
      // the container actually shows, which this page does not do.
      markSeen(target, older);
    } finally {
      setLoadingOlderFor((current) => (current === target ? null : current));
    }
  };
  // The list used to jump to the bottom when the draft's length changed, and not
  // when a message arrived: the dependency was `message.length`, the string in
  // the input, so the effect never fired for the thing it was written for. The
  // socket handler scrolled on its own instead - unconditionally - which yanked a
  // reader who had paged back down to the newest message (row 341).
  //
  // Three cases now, decided by what changed rather than by the fact that
  // something did:
  //
  // - a different thread, or its first page arriving: start at the newest
  //   message, which is what opening a thread means;
  // - rows inserted above the first row that was on screen: hold the reader where
  //   they were by moving scrollTop by the distance that row moved, so the row
  //   they were looking at stays under their eyes. Measured on the row itself
  //   rather than on the list's height, because the same commit can also append a
  //   message at the end - the height would count that message too and move the
  //   reader one row too far;
  // - a message appended at the end: follow it only when the reader was already
  //   at the bottom, so paging back is not undone by an arriving message.
  //
  // The measurement is read once, synchronously, in this effect. A prepended row
  // that grows after it lands - an avatar, an image - moves the rows below it
  // with no correction from here, so this holds the reader to the row, not to the
  // pixel. The buyer's thread had the same defect and the same fix.
  useEffect(() => {
    const rows = messages ?? [];
    if (rows.length === 0) return;
    const container = messageContainerRef.current;
    const previous = threadScroll.current;
    const firstId = rows[0]?.id ?? null;
    const sameThread = previous.conversationId === conversationId;
    // A height is only useful if it was measured on this thread's list. If the
    // first page arrived before the thread area mounted there is none, and
    // nothing can be measured against it - so the reader gets the behaviour a
    // first render has: the newest message.
    const measured = sameThread && previous.scrollHeight > 0;
    const rowOf = (id: string | null) =>
      container && id
        ? (container.querySelector(`[data-message-id="${id}"]`) as HTMLElement | null)
        : null;
    const anchor = rowOf(previous.firstId);
    const moved = anchor ? anchor.offsetTop - previous.firstOffsetTop : 0;

    if (!measured) {
      atBottomRef.current = true;
      scrollToBottom();
    } else if (container && moved > 0) {
      container.scrollTop = container.scrollTop + moved;
    } else if (atBottomRef.current) {
      scrollToBottom();
    }

    threadScroll.current = {
      conversationId: conversationId ?? null,
      firstId,
      scrollHeight: container?.scrollHeight ?? 0,
      firstOffsetTop: rowOf(firstId)?.offsetTop ?? 0,
    };
  }, [messages, conversationId]);

  useEffect(() => {
    if (conversationId && chats.length > 0) {
      const chat = chats.find((c) => c.conversationId === conversationId);
      setSelectedChat(chat || null);
      
      // Mark as seen when conversation is loaded from URL (e.g., after refresh).
      // The frame names the messages on screen, so the thread has to be loaded
      // before it goes - which is why the thread is a dependency below: this
      // runs again, empty-handed, once the messages arrive.
      if (chat && ws && ws.readyState === WebSocket.OPEN && !markedAsSeenConversations.has(conversationId)) {
        // A no-op when there is nothing to zero: this runs on every pass where
        // the page has no keyable message, and returning a fresh array each time
        // re-triggers the effect that called it, because the conversation list
        // is one of its dependencies.
        setChats((prev) => withoutUnread(prev, conversationId));
        if (markSeen(conversationId, messages) > 0) {
          setMarkedAsSeenConversations(prev => new Set(prev).add(conversationId));
        }
      }
    }
  }, [conversationId, chats, ws, markedAsSeenConversations, messages, markSeen]);

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      setTimeout(() => {
        const container = messageContainerRef.current;
        if (container) {
          container.scrollTop = container.scrollHeight;
          // The height the list has once the newest row is in view is the height
          // a later prepend is measured against.
          threadScroll.current.scrollHeight = container.scrollHeight;
        }
      }, 50);
    });
  };

  // How far from the end a reader can be and still be following the thread. Sized
  // against one message row, so a reader parked within a row of the newest message
  // is treated as reading it, rather than as having left and being left behind by
  // the next arrival.
  const AT_BOTTOM_SLACK_PX = 80;

  // A thread counts as "at the bottom" when the newest rows are on screen, with a
  // message's worth of slack so a reader who nudged the wheel is not treated as
  // having left. The scroll event is also where the height a prepend is measured
  // against stays current: the reader is looking at this list, so this is the list
  // a page arriving above it has to hold.
  const handleThreadScroll = () => {
    const container = messageContainerRef.current;
    if (!container) return;
    atBottomRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight <= AT_BOTTOM_SLACK_PX;
    threadScroll.current.scrollHeight = container.scrollHeight;
  };

  const { data: conversations, isLoading } = useQuery({
    queryKey: ["conversations"],
    queryFn: async () => {
      const res = await axiosInstance.get(
        "/chatting/api/get-seller-conversations"
      );
      return res.data.conversations;
    },
  });

  useEffect(() => {
    if (conversations) setChats(conversations);
  }, [conversations]);

  // Row 204: the socket reconnects on its own when its token expires or the
  // service restarts, and every frame sent while it was down is gone - the
  // thread on screen kept showing the messages it had and never asked again, so
  // a message stored during the gap simply never appeared. The thread and the
  // conversation list are refetched when the socket comes back. The page cannot
  // listen for the socket's own open event: it only receives the new socket
  // after that event fired, and wsReady is what the provider flips. Only a close
  // this tab saw counts, so a hard load - where the socket opens after mount -
  // does not refetch a thread it has just fetched.
  const wasReadyRef = useRef(wsReady);
  const sawCloseRef = useRef(false);
  useEffect(() => {
    const wasReady = wasReadyRef.current;
    if (wasReady && !wsReady) sawCloseRef.current = true;
    if (wsReady && !wasReady && sawCloseRef.current) {
      sawCloseRef.current = false;
      // A reader who has paged back keeps what they loaded: re-reading page one
      // would throw the older pages away and snap the thread to the newest ten.
      // The reconnect banner already says the thread may be stale, and a reader
      // at the newest page still gets the refetch.
      if (conversationId && page === 1) {
        // The line comes down only once the refetch has actually landed: a
        // failed refetch resolves in TanStack Query 5 too, and taking the line
        // away there would leave the old thread on screen with nothing saying it
        // is old - the failure keeps the line up, which is also the way back to
        // a retry.
        void queryClient
          .invalidateQueries({ queryKey: ["messages", conversationId] })
          .then(() => {
            if (queryClient.getQueryState(["messages", conversationId])?.status === "error") {
              setNeedsReload(true);
              return;
            }
            setNeedsReload(false);
            // The thread has to be marked again, and only once the refetch has
            // landed: dropping the marker before it resolves lets the next pass
            // mark the cache as it was, whose keys are already cleared.
            setMarkedAsSeenConversations((prev) => {
              if (!prev.has(conversationId)) return prev;
              const next = new Set(prev);
              next.delete(conversationId);
              return next;
            });
          });
      } else if (conversationId) {
        // Paged back, so nothing was refetched: say so and stay saying it. The
        // badge stays too - it is the only signal that a message arrived.
        setNeedsReload(true);
      }
      queryClient.invalidateQueries({ queryKey: ["conversations"] });
    }
    wasReadyRef.current = wsReady;
  }, [wsReady, conversationId, queryClient, page]);

  // Leaving and coming back loads the thread again, which makes the line true
  // again as well.
  useEffect(() => {
    setNeedsReload(false);
  }, [conversationId]);

  // The line's own way out: refetch page one, which is exactly what the skipped
  // invalidation would have done.
  const reloadThread = () => {
    if (!conversationId) return;
    // The line stays up until the refetch has actually landed. A refetch that
    // fails resolves the same as one that succeeds in TanStack Query 5, so
    // dropping the line here would leave the old thread on screen with nothing
    // saying it is old and no control to try again - and the mark below would
    // name keys already on screen while the server never hears about the missed
    // message, which is how the badge comes back with nothing to explain it.
    void queryClient
      .invalidateQueries({ queryKey: ["messages", conversationId] })
      .then(() => {
        if (queryClient.getQueryState(["messages", conversationId])?.status === "error") {
          setNeedsReload(true);
          return;
        }
        setNeedsReload(false);
        // This refetch is what puts the missed message on screen, so the badge
        // has to stop counting it in the same breath - otherwise the blue "1"
        // sits on the open thread beside the very message it is counting, which
        // is row 201 the other way round. The marking pass above cannot do it:
        // it is guarded by markedAsSeenConversations, and this visit spent that
        // mark on the first load, so the count would only clear after switching
        // threads and coming back. So the thread is marked here, and only once
        // the refetch has landed - for the same reason the reconnect path waits:
        // marking before it resolves names the cache as it was, whose keys are
        // already cleared.
        const reloaded = queryClient.getQueryData(["messages", conversationId]) as
          | any[]
          | undefined;
        if (markSeen(conversationId, reloaded ?? []) > 0) {
          setChats((prev) => withoutUnread(prev, conversationId));
          setMarkedAsSeenConversations((prev) => new Set(prev).add(conversationId));
        }
        // Page one starts at the newest message, so a thread the reader had
        // scrolled back through comes back opening at the top of what arrived -
        // the message the strip promised is below the fold, and by now the strip
        // and the count are both gone, so nothing else points at it. Take them
        // to it rather than leaving them to find it. This is here, on a reload
        // that landed, and not on every change of the thread: loading an older
        // page must not drag the reader to the bottom of the thread.
        scrollToBottom();
        // After the mark, not before: the list read back here then carries the
        // count the server has already been told to clear, rather than restoring
        // the badge that was just dropped.
        queryClient.invalidateQueries({ queryKey: ["conversations"] });
      });
  };

  // Take back one of your own messages. The server hides it for both sides and
  // pushes MESSAGE_DELETED, which removes it from every open tab; it is also
  // removed here straight away so the click feels instant.
  const handleDeleteMessage = async (messageId: string) => {
    setDeleteError(null);
    if (!window.confirm("Delete this message for everyone?")) return;
    try {
      await axiosInstance.delete(`/chatting/api/message/${messageId}`);
      queryClient.setQueryData(
        ["messages", conversationId],
        (old: any = []) => old.filter((msg: any) => msg.id !== messageId),
      );
      queryClient.invalidateQueries({ queryKey: ["conversations"] });
    } catch {
      setDeleteError("Could not delete the message. Try again.");
    }
  };

  // Row 1402. A send the socket took and never answered is the failure this page
  // could not see. WebSocket.send() only throws while the socket is CONNECTING;
  // on CLOSING or CLOSED it discards the data without a word, so the try/catch
  // this page carried could not fire on the arm it described - and nothing awaits
  // the handler anyway. The bubble this tab drew stayed in the thread as if the
  // message had gone, the composer was already emptied and the seller believed
  // they had replied.
  //
  // What the page can hold the service to is its answer: every stored message is
  // echoed back to its sender carrying the clientMessageId of the bubble that
  // asked (apps/chatting-service/src/websocket.ts, the sender's NEW_MESSAGE), and
  // a refused one is answered with the ERROR frame handled below.
  //
  // Ten seconds, not six, the window the buyer's inbox uses and for the same
  // reason: a false "not sent" invites a duplicate, which is visible and can be
  // deleted, while waiting costs nothing anyone notices - and it is safe because
  // a late answer settles the same bubble instead of contradicting a line already
  // on screen.
  //
  // What the window does when it closes is mark that bubble failed, not remove
  // it. The bubble holds the words, so there is one object and its state is what
  // changes; removing it would leave the text nowhere but the composer, where a
  // seller typing their next message would swallow it.
  const SEND_ACK_TIMEOUT_MS = 10000;
  const pendingAcks = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const settleAck = useCallback((clientMessageId?: string) => {
    if (!clientMessageId) return;
    const timer = pendingAcks.current.get(clientMessageId);
    if (timer) {
      clearTimeout(timer);
      pendingAcks.current.delete(clientMessageId);
    }
  }, []);

  const armAck = useCallback(
    (clientMessageId: string, target: string) => {
      const existing = pendingAcks.current.get(clientMessageId);
      if (existing) clearTimeout(existing);
      pendingAcks.current.set(
        clientMessageId,
        setTimeout(() => {
          pendingAcks.current.delete(clientMessageId);
          const cached = queryClient.getQueryData<any[]>(["messages", target]) ?? [];
          // Only a bubble still on screen and still unconfirmed is this timer's
          // to settle. An echo, a rejection, or the refetch a reconnect runs may
          // already have answered for it, and then there is nothing to say.
          const stillPending = cached.some(
            (msg: any) => msg?.id === clientMessageId && msg?.isOptimistic && !msg?.failed
          );
          if (!stillPending) return;
          queryClient.setQueryData(["messages", target], (old: any = []) =>
            old.map((msg: any) =>
              msg?.id === clientMessageId ? { ...msg, failed: true } : msg
            )
          );
        }, SEND_ACK_TIMEOUT_MS)
      );
    },
    [queryClient]
  );

  // The bubble holds the words, so a retry sends them again under the id they
  // already have. Storage is keyed on [conversationId, clientMessageId]
  // (apps/chatting-service/src/websocket.ts), so a retry of a message that did
  // land answers with the stored row instead of storing it twice.
  const handleRetryMessage = useCallback(
    (msg: any) => {
      if (!selectedChat || !seller || !msg?.id) return;
      if (!chatAvailable) {
        setSendError("Chat is not available on this build, so nothing was sent. Your message is still in the box.");
        return;
      }
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        setSendError("Chat is reconnecting. Your message was not sent. Try again when connected.");
        return;
      }
      const target = selectedChat.conversationId;
      queryClient.setQueryData(["messages", target], (old: any = []) =>
        old.map((row: any) => (row?.id === msg.id ? { ...row, failed: false } : row))
      );
      armAck(msg.id, target);
      ws.send(
        JSON.stringify({
          fromUserId: seller.id,
          toUserId: selectedChat.user.id,
          conversationId: target,
          messageBody: msg.content,
          senderType: "seller",
          clientMessageId: msg.id,
        })
      );
    },
    [selectedChat, seller, ws, queryClient, armAck]
  );

  // A timer that outlives the page has nothing left to settle.
  useEffect(
    () => () => {
      pendingAcks.current.forEach((timer) => clearTimeout(timer));
      pendingAcks.current.clear();
    },
    []
  );

  useEffect(() => {
    if (!ws) return;

    // A message the server did not store comes back as an ERROR frame, and this
    // page drew its bubble before the server had a say. Left alone, the bubble
    // stays on screen and the sidebar keeps the last line the send wrote, so the
    // seller is told their message went when it did not. The buyer's inbox has
    // answered this frame since row 441; the decision is the same one, so it comes
    // from the same helpers rather than being written a second time here.
    const handleSendFailure = (frame: any) => {
      const failure = readSendFailure(frame);
      // No settleAck here, and that is deliberate rather than an omission: the
      // frame takes the bubble out of the thread below (setQueryData(kept)), so
      // when the window closes the timer finds no bubble under that id and says
      // nothing. armAck also clears any timer already running for the id before
      // it arms a new one, so a retry cannot be settled by the previous send's
      // clock. Adding the call back would be a line no test can distinguish.
      const target = failure.conversationId || conversationId;
      const cached = target
        ? queryClient.getQueryData<any[]>(["messages", target])
        : undefined;
      setSendError(failure.message);
      if (!target || !cached) return;
      const { kept, failed } = splitOptimistic(cached, failure.clientMessageId);
      queryClient.setQueryData(["messages", target], kept);
      // The composer was emptied when the bubble was drawn. Hand the text back so
      // a rejected message is one the seller can still send, not one they retype.
      const lost = failed.find(
        (msg: any) => typeof msg?.content === "string" && msg.content
      )?.content;
      if (lost) setMessage((current) => (current ? current : lost));
      // The sidebar's last line was drawn from the same bubble, so it goes back to
      // the newest line the server has confirmed.
      const previousLine = lastSettledContent(cached);
      setChats((prevChats) =>
        prevChats.map((chat) =>
          chat.conversationId === target ? { ...chat, lastMessage: previousLine } : chat
        )
      );
      queryClient.invalidateQueries({ queryKey: ["conversations"] });
    };

    const handleMessage = (event: any) => {
      const data = JSON.parse(event.data);
      if (data.type === "ERROR") {
        handleSendFailure(data);
        return;
      }
      if (data.type === "MESSAGE_DELETED") {
        const gone = data.payload;
        // Only a thread that was opened has a cached list to edit; do not
        // create an empty one for a thread that never was.
        if (queryClient.getQueryData(["messages", gone.conversationId])) {
          queryClient.setQueryData(
            ["messages", gone.conversationId],
            (old: any = []) => old.filter((msg: any) => msg.id !== gone.messageId),
          );
        }
        // The sidebar's last line may have been this message.
        queryClient.invalidateQueries({ queryKey: ["conversations"] });
        return;
      }
      if (data.type === "NEW_MESSAGE") {
        const newMsg = data?.payload;
        // Only the sender's own echo carries the id of the bubble that asked;
        // that is the answer the ack timer is waiting for.
        settleAck(typeof newMsg?.clientMessageId === "string" ? newMsg.clientMessageId : undefined);
        if (newMsg.conversationId === conversationId) {
          queryClient.setQueryData(
            ["messages", conversationId],
            (old: any = []) => {
              const isOwnMessage =
                newMsg.senderType === "seller" &&
                newMsg.senderId === seller?.id;

              // The stored row's id, sender and time are kept. Without them the
              // bubble this page drew could not be deleted (the delete asks for
              // an id), could not be told apart from the other side's messages
              // by senderId, and lost the server's timestamp to a client clock.
              const settled = {
                id: newMsg.id,
                senderId: newMsg.senderId,
                content: newMsg.messageBody || newMsg.content || "",
                senderType: newMsg.senderType,
                seen: false,
                createdAt: newMsg.createdAt || new Date().toISOString(),
              };
              // A frame that arrives twice - a resend after reconnect, or an
              // echo for a row a refetch already brought in - replaces its row
              // instead of drawing a second bubble for it.
              const withoutSameId = (list: any[]) =>
                newMsg.id ? list.filter((msg: any) => msg.id !== newMsg.id) : list;

              if (isOwnMessage) {
                // Row 466: settle the bubble this tab drew, not every bubble in
                // the thread. The echo names it by clientMessageId. Without a
                // name there is nothing to match on, so the older behaviour -
                // take every optimistic bubble off, since one of them may be the
                // one that failed - stays as the fallback.
                const withoutOwnBubble = (list: any[]) =>
                  newMsg.clientMessageId
                    ? list.filter((msg: any) => msg.id !== newMsg.clientMessageId)
                    : list.filter((msg: any) => !msg.isOptimistic);
                return [...withoutSameId(withoutOwnBubble(old)), settled];
              }
              return [...withoutSameId(old), settled];
            }
          );
          // No scroll here: the effect above decides, because a message arriving
          // is only one of the three ways this list changes, and only a reader
          // who is already at the bottom should follow it.
          // A message that lands in the thread being read is read. Naming it
          // here is what stops the sidebar showing a badge next to the bubble
          // the seller is looking at; the marking effect cannot cover it,
          // because it runs against the cached page and this frame is not in it.
          sendSeen(
            newMsg.conversationId,
            incomingMessageKeys(newMsg, conversationId, "seller")
          );
        }

        setChats((prevChats) =>
          prevChats.map((chat) =>
            chat.conversationId === newMsg.conversationId
              // messageBody, not messageText(a || b): `||` picks an object over
              // the fallback before any guard sees it, and the preview blanks to
              // "No messages yet" for a thread that just received a message.
              ? { ...chat, lastMessage: messageBody(newMsg.content, newMsg.messageBody) }
              : chat
          )
        );
      }
      if (data.type === "UNSEEN_COUNT_UPDATE") {
        const { conversationId: updatedId, count } = data.payload;
        setChats((prevChats) =>
          prevChats.map((chat) =>
            chat.conversationId === updatedId
              ? {
                  ...chat,
                  // A count for the thread on screen is not a badge: it is the
                  // message being read. The member is cleared above; the sidebar
                  // has to say the same thing.
                  unreadCount: updatedId === conversationId ? 0 : count,
                }
              : chat
          )
        );
      }
      if (data.type === "USER_ONLINE_STATUS") {
        const { userId, isOnline } = data.payload;
        setChats((prevChats) =>
          prevChats.map((chat) =>
            chat.user?.id === userId
              ? { ...chat, user: { ...chat.user, isOnline } }
              : chat
          )
        );
        if (selectedChat?.user?.id === userId) {
          setSelectedChat((prev: any) => prev ? {
            ...prev,
            user: { ...prev.user, isOnline }
          } : null);
        }
      }
    };

    ws.onmessage = handleMessage;

    return () => {
      ws.onmessage = null;
    };
  }, [ws, conversationId, queryClient, sendSeen, settleAck]);

  const handleChatSelect = (chat: any) => {
    setChats((prev) =>
      prev.map((c) =>
        c.conversationId === chat.conversationId ? { ...c, unreadCount: 0 } : c
      )
    );
    router.push(`?conversationId=${chat.conversationId}`);

    if (ws && ws.readyState === WebSocket.OPEN) {
      // The thread on screen still belongs to the conversation being left, so
      // the keys come from the cached list for the one being opened. On a first
      // visit that list does not exist yet and nothing goes here - the effect
      // above marks the thread once it has loaded.
      const rendered =
        queryClient.getQueryData<any[]>(["messages", chat.conversationId]) ?? [];
      if (markSeen(chat.conversationId, rendered) > 0) {
        setMarkedAsSeenConversations(prev => new Set(prev).add(chat.conversationId));
      }
    }
  };

  const handleSend = (e: any) => {
    e.preventDefault();
    if (!message.trim() || !selectedChat || !seller) return;
    if (!chatAvailable) {
      setSendError("Chat is not available on this build, so nothing was sent. Your message is still in the box.");
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setSendError("Chat is reconnecting. Your message was not sent. Try again when connected.");
      return;
    }
    setSendError(null);

    // Row 466: the id of the bubble this tab draws, sent with the message. The
    // echo of a send names it, so one echo settles one bubble instead of taking
    // every optimistic bubble in the thread off the screen. Row 1402: the one
    // thing that resends a message is a failed bubble's own retry, and it reuses
    // this id on purpose - the server keys storage on it, so a retry of a message
    // that did land answers with the stored row rather than storing it twice.
    const tempMessageId = `temp_${Date.now()}_${Math.random()}`;
    const payload = {
      fromUserId: seller.id,
      toUserId: selectedChat.user.id,
      messageBody: message,
      conversationId: selectedChat.conversationId,
      senderType: "seller",
      clientMessageId: tempMessageId,
    };
    const optimisticMessage = {
      id: tempMessageId,
      content: message,
      senderType: "seller",
      seen: false,
      createdAt: new Date().toISOString(),
      isOptimistic: true,
    };

    queryClient.setQueryData(
      ["messages", selectedChat.conversationId],
      (old: any = []) => [...old, optimisticMessage]
    );

    // Armed before the frame goes, so a send that is discarded on the way out is
    // already being waited on.
    armAck(tempMessageId, selectedChat.conversationId);
    ws.send(JSON.stringify(payload));

    // Sending is reading: whatever the thread is showing has been seen.
    markSeen(
      selectedChat.conversationId,
      queryClient.getQueryData<any[]>(["messages", selectedChat.conversationId]) ?? []
    );

    setChats((prevChats) =>
      prevChats.map((chat) =>
        chat.conversationId === selectedChat.conversationId
          ? { ...chat, lastMessage: payload.messageBody, unreadCount: 0 }
          : chat
      )
    );
    setMarkedAsSeenConversations(prev => new Set(prev).add(selectedChat.conversationId));
    setMessage("");
    scrollToBottom();
  };

  const handleSendImage = (imageUrl: string) => {
    if (!selectedChat || !seller) return;
    if (!chatAvailable) {
      setSendError("Chat is not available on this build, so nothing was sent. Your image is still attached.");
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setSendError("Chat is reconnecting. Your image was not sent. Try again when connected.");
      return;
    }

    setSendError(null);
    const tempMessageId = `temp_${Date.now()}_${Math.random()}`;
    const payload = {
      fromUserId: seller.id,
      toUserId: selectedChat.user.id,
      messageBody: imageUrl,
      conversationId: selectedChat.conversationId,
      senderType: "seller",
      // Same id on an image: it is a bubble this tab drew too.
      clientMessageId: tempMessageId,
    };
    const optimisticMessage = {
      id: tempMessageId,
      content: imageUrl,
      senderType: "seller",
      seen: false,
      createdAt: new Date().toISOString(),
      isOptimistic: true,
    };

    queryClient.setQueryData(
      ["messages", selectedChat.conversationId],
      (old: any = []) => [...old, optimisticMessage]
    );

    armAck(tempMessageId, selectedChat.conversationId);
    ws.send(JSON.stringify(payload));

    setChats((prevChats) =>
      prevChats.map((chat) =>
        chat.conversationId === selectedChat.conversationId
          ? { ...chat, lastMessage: "📷 Image" }
          : chat
      )
    );

    scrollToBottom();
  };

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="max-w-7xl mx-auto p-6">
        {/* Page Header */}
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-slate-900 mb-2">Messages</h1>
          <p className="text-slate-600">Manage your customer conversations</p>
        </div>
        
        <div className="flex flex-col lg:flex-row h-[calc(100vh-200px)] bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
          <div className="w-full lg:w-80 border-r border-slate-200 bg-white">
            <div className="p-4 border-b border-slate-200 bg-slate-50">
              <h2 className="text-lg font-semibold text-slate-900">Conversations</h2>
            </div>
            <div className="divide-y divide-slate-100">
              {isLoading ? (
                <div className="py-8 text-center">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto mb-3"></div>
                  <p className="text-slate-500 text-sm">Loading conversations...</p>
                </div>
              ) : chats.length === 0 ? (
                <div className="py-12 text-center">
                  <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mx-auto mb-4">
                    <svg className="w-8 h-8 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                  </div>
                  <p className="text-slate-500 text-sm">No conversations yet</p>
                  <p className="text-slate-400 text-xs mt-1">Customer messages will appear here</p>
                </div>
              ) : (
                chats.map((chat) => {
                  const isActive =
                    selectedChat?.conversationId === chat.conversationId;
                  return (
                    <button
                      key={chat.conversationId}
                      onClick={() => handleChatSelect(chat)}
                      className={`w-full text-left p-4 transition-colors duration-200 hover:bg-slate-50 ${
                        isActive ? "bg-blue-50 border-r-2 border-blue-600" : ""
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <div className="relative">
                          <Image
                            src={
                              chat.user?.avatar ||
                              "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756"
                            }
                            alt={chat.user?.name}
                            width={44}
                            height={44}
                            className="rounded-full object-cover border-2 border-white shadow-sm w-11 h-11"
                          />
                          {/* One condition for the dot and the line: a green
                              dot beside an amber "may be out of date" reads as
                              online at a glance, which is the disagreement this
                              fixes. */}
                          {(!wsReady || chat.user?.isOnline) && (
                            <span
                              className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white ${
                                wsReady ? "bg-green-500" : "bg-amber-400"
                              }`}
                            />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex justify-between items-start mb-1">
                            <h3 className={`text-sm font-semibold truncate ${
                              isActive ? "text-blue-900" : "text-slate-900"
                            }`}>
                              {chat.user?.name}
                            </h3>
                            {chat?.unreadCount > 0 && (
                              <span className="ml-2 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full text-xs font-medium bg-blue-600 text-white">
                                {chat?.unreadCount}
                              </span>
                            )}
                          </div>
                          <p className={`text-xs truncate ${
                            isActive ? "text-blue-700" : "text-slate-500"
                          }`}>
                            {previewLine(chat)}
                          </p>
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="flex-1 flex flex-col bg-slate-50">
            {selectedChat ? (
              <>
                {/* Chat Header */}
                <div className="p-4 border-b border-slate-200 bg-white flex items-center gap-4">
                  <div className="relative">
                    <Image
                      src={
                        selectedChat.user?.avatar ||
                        "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756"
                      }
                      alt={selectedChat.user.name}
                      width={48}
                      height={48}
                      className="rounded-full border-2 border-white shadow-sm object-cover w-12 h-12"
                    />
                    {chatAvailable && (!wsReady || selectedChat.user?.isOnline) && (
                      <span
                        className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 border-white ${
                          wsReady ? "bg-green-500" : "bg-amber-400"
                        }`}
                      />
                    )}
                  </div>
                  <div>
                    <h2 className="text-slate-900 font-semibold text-lg">
                      {selectedChat.user?.name}
                    </h2>
                    <p className={`text-sm flex items-center gap-1 ${
                      !wsReady
                        ? "text-amber-700"
                        : selectedChat.user?.isOnline
                          ? "text-green-600"
                          : "text-slate-500"
                    }`}>
                      <span className={`w-2 h-2 rounded-full ${
                        !wsReady
                          ? "bg-amber-400"
                          : selectedChat.user?.isOnline
                            ? "bg-green-500"
                            : "bg-slate-400"
                      }`} />
                      {/* While our own socket is down this page cannot know
                          whether the other person is still there: the last
                          presence frame it has may be minutes old. Saying
                          "Online" right beside "Chat is reconnecting" reads as
                          a fact the page cannot support. */}
                      {!chatAvailable
                        ? "Online status is not available on this build"
                        : !wsReady
                          ? "Online status may be out of date"
                          : selectedChat.user?.isOnline
                            ? "Online"
                            : formatLastSeen(selectedChat.user?.lastSeenAt)}
                    </p>
                  </div>
                </div>

                {/* A thread that was open while the socket was down can be
                    missing messages the server already stored, and nothing on
                    the page said so. The refetch above fixes it once the socket
                    is back; this says it while it is not. */}
                {!chatAvailable ? (
                  <div
                    role="status"
                    className="px-4 py-2 text-xs bg-amber-50 text-amber-800 border-b border-amber-200"
                  >
                    Chat is not available on this build. You can read your messages here, but
                    nothing can be sent until it is.
                  </div>
                ) : !wsReady ? (
                  <div
                    role="status"
                    className="px-4 py-2 text-xs bg-amber-50 text-amber-800 border-b border-amber-200"
                  >
                    Chat is reconnecting. Messages may be out of date until it reconnects.
                  </div>
                ) : null}
                {/* Reconnected, but this thread was not refetched because the
                    reader had paged back. The reconnecting banner going away
                    would otherwise say the thread is current. */}
                {wsReady && needsReload && (
                  <div
                    role="status"
                    className="px-4 py-2 text-xs bg-amber-50 text-amber-800 border-b border-amber-200 flex items-center gap-2"
                  >
                    <span>
                      New messages may have arrived while you were reading older ones.
                    </span>
                    <button
                      onClick={reloadThread}
                      className="underline font-medium hover:text-amber-900"
                    >
                      Reload to see them
                    </button>
                  </div>
                )}

                {/* Messages Container */}
                <div
                  ref={messageContainerRef}
                  onScroll={handleThreadScroll}
                  className="flex-1 overflow-y-auto p-6 space-y-4 bg-slate-50"
                >
                  {hasMore && (
                    <div className="flex justify-center mb-4">
                      <button
                        onClick={loadMoreMessages}
                        disabled={loadingOlder}
                        className={`text-xs px-4 py-2 rounded-full transition-colors ${
                          loadingOlder
                            ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                            : "bg-slate-200 hover:bg-slate-300 text-slate-700"
                        }`}
                      >
                        {loadingOlder ? "Loading…" : "Load Previous Messages"}
                      </button>
                    </div>
                  )}
                  {messages.map((msg: any, index: number) =>
                    // A line the platform wrote, such as the seller's own answer to
                    // a help request (row 484): the same sentence both people read,
                    // centred, and not one side's bubble.
                    msg.kind === "system" || msg.senderType === "system" ? (
                      <div
                        key={msg.id ?? index}
                        data-message-id={msg.id}
                        data-message-kind="system"
                        className="mx-auto my-1 max-w-[85%] rounded-full bg-slate-100 px-4 py-2 text-center text-xs text-slate-600"
                      >
                        {messageText(msg.content)}
                      </div>
                    ) : (
                    <div
                      // Keyed by the stored id, so prepending an older page does
                      // not remount every row and reload its images.
                      key={msg.id ?? index}
                      // The effect measures a prepend against this row, so a page
                      // arriving above the reader holds them where they were.
                      data-message-id={msg.id}
                      className={`flex flex-col ${
                        msg.senderType === "seller"
                          ? "items-end"
                          : "items-start"
                      } max-w-[80%] ${
                        msg.senderType === "seller" ? "ml-auto" : "mr-auto"
                      }`}
                    >
                      <div
                        className={`${
                          msg.senderType === "seller"
                            ? "bg-blue-600 text-white shadow-md"
                            : "bg-white text-slate-900 border border-slate-200 shadow-sm"
                        } ${msg.messageType === "image" ? "p-2" : "px-4 py-3"} rounded-2xl max-w-full break-words ${
                          msg.failed ? "ring-2 ring-red-300 ring-offset-1" : ""
                        }`}
                      >
                        {msg.messageType === "image" || isImageMessage(msg.content) ? (
                          isImageMessage(messageText(msg.content)) || isImageMessage(messageText(msg.text)) ? (
                          <div className="relative">
                            <img
                              src={messageText(msg.text) || messageText(msg.content)}
                              alt="Shared image"
                              className="max-w-full max-h-64 rounded-xl object-cover cursor-pointer hover:opacity-90 transition-opacity"
                              onClick={() => window.open(messageText(msg.text) || messageText(msg.content), '_blank')}
                              onError={(e) => {
                                const target = e.target as HTMLImageElement;
                                target.style.display = 'none';
                                const parent = target.parentElement;
                                if (parent) {
                                  parent.innerHTML = `<p class="text-sm text-slate-500 p-2">📷 Image failed to load</p>`;
                                }
                              }}
                            />
                          </div>
                          ) : (
                            <p className="text-sm italic text-slate-400 leading-relaxed">{UNSHOWABLE}</p>
                          )
                        ) : (
                          <p
                            className={`text-sm leading-relaxed ${
                              messageBody(msg.text, msg.content) === UNSHOWABLE ? "italic text-slate-400" : ""
                            }`}
                          >
                            {messageBody(msg.text, msg.content)}
                          </p>
                        )}
                      </div>
                      <div
                        className={`text-xs text-slate-400 mt-2 px-1 ${
                          msg.senderType === "seller"
                            ? "text-right"
                            : "text-left"
                        }`}
                      >
                        {msg.time ||
                          formatTime(msg.createdAt)}
                        {msg.failed ? (
                          // Nothing was stored, so there is nothing to delete;
                          // what the bubble needs is a way to send it again.
                          <button
                            type="button"
                            onClick={() => handleRetryMessage(msg)}
                            className="ml-2 font-medium text-red-600 underline hover:text-red-700"
                          >
                            Not sent. Tap to retry.
                          </button>
                        ) : (
                          msg.senderType === "seller" && msg.id && (
                            <button
                              type="button"
                              onClick={() => handleDeleteMessage(msg.id)}
                              className="ml-2 text-slate-400 hover:text-red-500"
                            >
                              Delete
                            </button>
                          )
                        )}
                      </div>
                    </div>
                    )
                  )}
                </div>

                {/* One message, one shape, and the shape is the buyer inbox's:
                    a bordered line with its own way out. The seller's was a bare
                    line, so the only ways to be rid of a refusal were to attempt
                    the action again or to leave the thread - and leaving the
                    thread is what clears it now, which is a way out the reader
                    did not ask for. */}
                {sendError && (
                  <div role="alert" className="mx-4 mb-2 flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                    <span>{sendError}</span>
                    <button
                      type="button"
                      onClick={() => setSendError(null)}
                      className="shrink-0 text-red-500 hover:text-red-700"
                    >
                      Dismiss
                    </button>
                  </div>
                )}
                {deleteError && (
                  <div role="alert" className="mx-4 mb-2 flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                    <span>{deleteError}</span>
                    <button
                      type="button"
                      onClick={() => setDeleteError(null)}
                      className="shrink-0 text-red-500 hover:text-red-700"
                    >
                      Dismiss
                    </button>
                  </div>
                )}
                <ChatInput
                  message={message}
                  setMessage={setMessage}
                  onSendMessage={handleSend}
                  onSendImage={handleSendImage}
                />
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center">
                <div className="text-center">
                  <div className="w-20 h-20 bg-slate-100 rounded-full flex items-center justify-center mx-auto mb-4">
                    <svg className="w-10 h-10 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                  </div>
                  <h3 className="text-slate-900 font-medium text-lg mb-2">Welcome to Messages</h3>
                  <p className="text-slate-500 text-sm">Select a conversation from the sidebar to start chatting with your customers</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default function InboxPage() {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center items-center min-h-[60vh]">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
        </div>
      }
    >
      <ChatPageInner />
    </Suspense>
  );
}
