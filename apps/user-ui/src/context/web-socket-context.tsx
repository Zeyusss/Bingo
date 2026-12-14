'use client'

import { ReconnectBudget, SOCKET_CLOSE_UNAUTHORIZED, chatSocketUrl } from "@packages/utils/socket-retry";
import { csrfFetch } from "@packages/libs/auth/csrf-client";
import { createContext, useContext, useEffect, useRef, useState } from "react";

const WebSocketContext = createContext<any>(null);

export const WebSocketProvider =({
    children,
    user
}:{
    children:React.ReactNode;
    user:any;
})=>{
    const [wsReady,setWsReady] = useState(false);
    const [socketUnavailable,setSocketUnavailable] = useState(false);
    const wsRef = useRef<WebSocket | null>(null);
    const [unreadCounts,setUnreadCounts] = useState<Record<string,number>>({});

    useEffect(()=>{
    if(!user?.id) return;

    // The socket closes on its own: the access token behind it lives 15 minutes,
    // the server closes it when the session ends, and a restart of the chat
    // service drops it. Without a reconnect the tab went dead and stayed dead
    // until a reload.
    let closedByUs = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    // The retry counter lives in one place that knows what counts as a working
    // connection: resetting it on every open meant a server that accepted and
    // closed at once was retried at one second forever.
    const budget = new ReconnectBudget();

    // Nothing to connect to is a configuration error, not a dropped connection: building a socket
    // against an unset variable fails, closes, and re-enters the reconnect path below, which
    // refreshes a single-use token on every round. The page keeps working without the socket; it
    // just says so instead of spinning.
    const socketUrl = chatSocketUrl(process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI);
    if (!socketUrl) {
      setSocketUnavailable(true);
      return;
    }

    const connect = () => {
      const ws = new WebSocket(socketUrl);
      wsRef.current = ws;

      ws.onopen = ()=>{
          budget.noteOpen(Date.now());
          setWsReady(true);
      }

      ws.onmessage = (event)=>{
          const data = JSON.parse(event.data);

          if(data.type === "UNSEEN_COUNT_UPDATE"){
              const {conversationId,count} = data.payload;
              setUnreadCounts((prev:any)=> ({...prev,[conversationId]: count}));
          }

      }

      // onerror is always followed by onclose, which drives the retry.
      ws.onerror = ()=>{};

      ws.onclose = async (event?: CloseEvent)=>{
          const closeCode = event?.code;
          setWsReady(false);
          if (closedByUs) return;

          // Get a fresh access token first: an expired one is the usual reason
          // the socket closed, and reconnecting with it is refused again.
          // A refresh only helps when the server refused the connection on auth: 4001 is what
          // apps/chatting-service/src/websocket.ts closes with for a refused handshake and for a
          // session that died. Any other close - a service that is down (1006), a tab going away, a
          // proxy restart - leaves a valid token in place, and refreshing on those rotated a
          // single-use refresh token on every retry: two reconnects 10ms apart, the loser presenting
          // the token the winner had just retired, and the 400 branch clearing the cookies it was
          // handed. That is how a broken socket looked like a sign-out.
          if (closeCode === SOCKET_CLOSE_UNAUTHORIZED) {
            try {
              // The role is explicit here, the same as on the axios refresh. Without
              // it the server reads whichever refresh cookie comes first, and a
              // browser still holding an admin cookie re-minted an admin session
              // from the storefront's socket reconnect - which is what kept chat and
              // the blog refusing a buyer after his role changed.
              // Row 297: the refresh is a cookie-authenticated write, so it
              // carries the CSRF token; csrfFetch retries once when the tab had
              // none yet, and never treats the refusal as a sign-out.
              await csrfFetch("user", `${process.env.NEXT_PUBLIC_SERVER_URL}/api/refresh-token`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ role: "user" }),
              });
            } catch {
              // Offline, or the refresh failed; the backoff below still applies.
          }
          }

          // The refresh above is awaited, and the component can unmount while
          // it is in flight: the cleanup clears retryTimer, which does not exist
          // yet, so without this check the timer set below would still fire and
          // build a socket for a provider that is gone.
          if (closedByUs) return;

          retryTimer = setTimeout(connect, budget.noteClosed(Date.now()));
      }
    };

    connect();

    return ()=>{
        closedByUs = true;
        if (retryTimer) clearTimeout(retryTimer);
        wsRef.current?.close();
    }
    },[user?.id])

    // The app never waits on the socket. `if (!wsReady) return null` used to sit
    // here, so a chat outage blanked the whole shop, dashboard and order pages.
    return (
        <WebSocketContext.Provider value={{ws:wsRef.current,wsReady,unreadCounts,socketUnavailable}}>
        {children}
    </WebSocketContext.Provider>
    )
}

export const useWebSocket = ()=> useContext(WebSocketContext);
