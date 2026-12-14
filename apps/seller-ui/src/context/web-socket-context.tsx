'use client'

import { ReconnectBudget, chatEndpointOf } from "@packages/utils/socket-retry";
import { csrfFetch } from "@packages/libs/auth/csrf-client";
import { createContext, useContext, useEffect, useRef, useState } from "react";

const WebSocketContext = createContext<any>(null);

export const WebSocketProvider =({
    children,
    seller
}:{
    children:React.ReactNode;
    seller:any;
})=>{
    // A build can ship without the chat endpoint, and `new WebSocket(undefined)` throws.
    // The reconnect budget cannot tell that from a down server, so the app spent it against a
    // socket that was never going to open and the inbox said "reconnecting" forever. The
    // endpoint is read once here and published as `chatAvailable`, so every screen says the
    // same thing about a build that has no chat rather than each guessing from a closed socket.
    const chatEndpoint = chatEndpointOf(process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI);
    const chatAvailable = chatEndpoint !== null;
    const [wsReady,setWsReady] = useState(false);
    const wsRef = useRef<WebSocket | null>(null);
    const [unreadCounts,setUnreadCounts] = useState<Record<string,number>>({});

    useEffect(()=>{
    if(!seller?.id || !chatEndpoint) return;

    // Same as the buyer side: the socket closes when its 15-minute token
    // expires or the session ends, so it has to come back on its own.
    let closedByUs = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    // The retry counter lives in one place that knows what counts as a working
    // connection: resetting it on every open meant a server that accepted and
    // closed at once was retried at one second forever.
    const budget = new ReconnectBudget();

    const connect = () => {
      const ws = new WebSocket(chatEndpoint!);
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

      ws.onerror = ()=>{};

      ws.onclose = async ()=>{
          setWsReady(false);
          if (closedByUs) return;

          try {
            // The role is explicit here, the same as on the axios refresh. Without
            // it the server reads whichever refresh cookie comes first, so a
            // browser holding another session's cookie would refresh that one
            // instead of the seller session this socket belongs to.
            // Row 297: the refresh is a cookie-authenticated write, so it
            // carries the CSRF token; csrfFetch retries once when the tab had
            // none yet, and never treats the refusal as a sign-out.
            await csrfFetch("seller", `${process.env.NEXT_PUBLIC_SERVER_URL}/api/refresh-token`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: "seller" }),
            });
          } catch {
            // Offline, or the refresh failed; the backoff below still applies.
          }

          // The refresh above is awaited, and the dashboard can unmount while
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
    },[seller?.id, chatEndpoint])

    // Never gate the dashboard on the socket.
    return (
        <WebSocketContext.Provider value={{ws:wsRef.current,wsReady,chatAvailable,unreadCounts}}>
        {children}
    </WebSocketContext.Provider>
    )
}

export const useWebSocket = ()=> useContext(WebSocketContext);
