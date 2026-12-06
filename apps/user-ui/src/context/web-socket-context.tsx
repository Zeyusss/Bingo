'use client'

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
    let attempts = 0;

    const connect = () => {
      const ws = new WebSocket(process.env.NEXT_PUBLIC_CHATTING_wEBSOCKET_URI!);
      wsRef.current = ws;

      ws.onopen = ()=>{
          attempts = 0;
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
            await fetch(`${process.env.NEXT_PUBLIC_SERVER_URL}/api/refresh-token`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: "user" }),
            });
          } catch {
            // Offline, or the refresh failed; the backoff below still applies.
          }

          const delay = Math.min(30000, 1000 * 2 ** attempts);
          attempts++;
          retryTimer = setTimeout(connect, delay);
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
        <WebSocketContext.Provider value={{ws:wsRef.current,wsReady,unreadCounts}}>
        {children}
    </WebSocketContext.Provider>
    )
}

export const useWebSocket = ()=> useContext(WebSocketContext);
