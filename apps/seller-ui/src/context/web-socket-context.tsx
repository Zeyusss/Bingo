'use client'

import { createContext, useContext, useEffect, useRef, useState } from "react";

const WebSocketContext = createContext<any>(null);

export const WebSocketProvider =({
    children,
    seller
}:{
    children:React.ReactNode;
    seller:any;
})=>{
    const [wsReady,setWsReady] = useState(false);
    const wsRef = useRef<WebSocket | null>(null);
    const [unreadCounts,setUnreadCounts] = useState<Record<string,number>>({});

    useEffect(()=>{
    if(!seller?.id) return;

    // Same as the buyer side: the socket closes when its 15-minute token
    // expires or the session ends, so it has to come back on its own.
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

      ws.onerror = ()=>{};

      ws.onclose = async ()=>{
          setWsReady(false);
          if (closedByUs) return;

          try {
            // The role is explicit here, the same as on the axios refresh. Without
            // it the server reads whichever refresh cookie comes first, so a
            // browser holding another session's cookie would refresh that one
            // instead of the seller session this socket belongs to.
            await fetch(`${process.env.NEXT_PUBLIC_SERVER_URL}/api/refresh-token`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: "seller" }),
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
    },[seller?.id])

    // Never gate the dashboard on the socket.
    return (
        <WebSocketContext.Provider value={{ws:wsRef.current,wsReady,unreadCounts}}>
        {children}
    </WebSocketContext.Provider>
    )
}

export const useWebSocket = ()=> useContext(WebSocketContext);
