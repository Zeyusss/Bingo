'use client'

import { ReconnectBudget, chatEndpointOf } from "@packages/utils/socket-retry";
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
    if(!user?.id || !chatEndpoint) return;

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

      // onerror is always followed by onclose, which drives the retry.
      ws.onerror = ()=>{};

      ws.onclose = async ()=>{
          setWsReady(false);
          if (closedByUs) return;

          // Get a fresh access token first: an expired one is the usual reason
          // the socket closed, and reconnecting with it is refused again.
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
    },[user?.id, chatEndpoint])

    // The app never waits on the socket. `if (!wsReady) return null` used to sit
    // here, so a chat outage blanked the whole shop, dashboard and order pages.
    return (
        <WebSocketContext.Provider value={{ws:wsRef.current,wsReady,chatAvailable,unreadCounts}}>
        {children}
    </WebSocketContext.Provider>
    )
}

export const useWebSocket = ()=> useContext(WebSocketContext);
