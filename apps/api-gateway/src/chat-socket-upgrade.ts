import type { IncomingMessage, Server } from "http";
import net from "net";
import type { Duplex } from "stream";

// The chat socket has to reach chatting-service through the one door DEPLOY.md
// allows, and the HTTP proxy cannot carry it: express-http-proxy forwards a
// request and its response, while a WebSocket asks the server to stop parsing
// HTTP at the upgrade and hand over the connection. The gateway therefore
// answers that one request itself, as a tunnel: the upgrade is forwarded to the
// chatting service as it arrived, and from the 101 onward the two sockets are
// joined and the gateway reads nothing that passes through them.
//
// A tunnel rather than `ws: true` on a proxy library: a WebSocket connection is
// one TCP connection that happens to begin with an HTTP request, so forwarding
// it is writing that request upstream and then copying bytes both ways. The
// library that would do it for us is not a dependency of this app, and nothing
// else on the gateway needs it, so the twenty lines below are cheaper than a
// package - and they keep the handshake byte for byte, which is the thing a
// rewriting proxy gets wrong first.

// The same path the HTTP mount uses. `app.use("/chatting", ...)` matches the
// path itself and everything under it, and the socket has to answer on the same
// door rather than a second one: a deployment publishes one port.
export const CHAT_SOCKET_PATH = "/chatting";

// A chat service that accepts the connection and never answers must not hold the
// client open: the same reason every HTTP mount carries a timeout. This one only
// covers the wait for the connection and the handshake - once the tunnel is
// established the connection is the client's and it lives as long as the chat
// session does.
const CONNECT_TIMEOUT_MS = 10_000;

// 502 in the same shape the HTTP mounts answer with, so a socket that fails
// because the service is down reads as a gateway failure in a network panel
// instead of as a silent close.
const UPSTREAM_UNREACHABLE_RESPONSE =
  "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

const isChatSocketPath = (url: string): boolean => {
  const path = url.split("?")[0];
  return path === CHAT_SOCKET_PATH || path.startsWith(`${CHAT_SOCKET_PATH}/`);
};

// The request as it arrived, rendered back into the bytes the upstream parses.
// `rawHeaders` keeps the order and the spelling the client sent, which is what
// the upstream's parser expects to see, and nothing is added or rewritten here:
// the chat service authenticates the socket from the cookie on this request and
// refuses an Origin it does not know, so a header changed here would be a
// decision taken for the client rather than about it.
const renderUpgradeRequest = (request: IncomingMessage): string => {
  const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`];
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
};

type Tunnel = { client: Duplex; upstream: net.Socket };

/**
 * Answers the chat socket's upgrade on the gateway's own HTTP server and tunnels
 * it to the chatting service. Returns the function that closes the tunnels it
 * opened, for graceful shutdown: `server.close()` ends the listener but not a
 * connection that left HTTP behind.
 */
export const installChatSocketUpgrade = (
  server: Server,
  chattingServiceUrl: string,
): (() => void) => {
  let target: URL;
  try {
    target = new URL(chattingServiceUrl);
  } catch {
    console.error(
      `[api-gateway] CHATTING_SERVICE_URL is not a URL ("${chattingServiceUrl}"); /chatting sockets will be refused.`,
    );
    return () => {};
  }
  if (target.protocol !== "http:") {
    // The services behind the gateway are plain HTTP on a private network
    // (DEPLOY.md 1a). A TLS upstream would need a second connection type here,
    // and a socket that silently failed to connect is worse than one the log
    // says was refused.
    console.error(
      `[api-gateway] CHATTING_SERVICE_URL is ${target.protocol}//; the chat socket upgrade needs the service's plain http address, so /chatting sockets will be refused.`,
    );
    return () => {};
  }
  const host = target.hostname;
  const port = Number(target.port || 80);

  const tunnels = new Set<Tunnel>();

  const closeTunnels = () => {
    for (const tunnel of tunnels) {
      tunnel.client.destroy();
      tunnel.upstream.destroy();
    }
    tunnels.clear();
  };

  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = request.url ?? "";
    if (!isChatSocketPath(url)) {
      // Nothing else on this gateway upgrades today. An upgrade on another path
      // is closed without an answer, exactly as it was before this listener
      // existed: this adds a door, it does not open one.
      console.warn(
        `[api-gateway] closed an upgrade on ${url.split("?")[0]}: no route upgrades there`,
      );
      socket.destroy();
      return;
    }

    const upstream = net.connect({ host, port });
    const tunnel: Tunnel = { client: socket, upstream };
    tunnels.add(tunnel);

    let done = false;
    const teardown = () => {
      if (done) return;
      done = true;
      tunnels.delete(tunnel);
      socket.destroy();
      upstream.destroy();
    };

    let connected = false;
    const connectTimer = setTimeout(() => {
      console.error(
        `[api-gateway] chatting-service did not answer an upgrade on ${host}:${port} within ${CONNECT_TIMEOUT_MS}ms`,
      );
      teardown();
    }, CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    upstream.once("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      upstream.write(renderUpgradeRequest(request));
      // `head` is whatever the client sent after the request headers, and it is
      // already past the parser: dropping it would lose the client's first frame
      // on a handshake the client batched.
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });

    upstream.on("error", (error) => {
      console.error(
        `[api-gateway] chat socket upstream ${host}:${port} failed:`,
        (error as NodeJS.ErrnoException)?.code ?? error?.message ?? error,
      );
      if (!connected) {
        // Nothing has been written to the client yet, so it can be told why.
        // The tunnel is finished before the response goes out: the upstream's
        // own close would otherwise reach teardown first and destroy a socket
        // holding a response that has not left yet.
        done = true;
        tunnels.delete(tunnel);
        upstream.destroy();
        socket.end(UPSTREAM_UNREACHABLE_RESPONSE);
        return;
      }
      teardown();
    });
    socket.on("error", teardown);
    // One side closing ends both: a half-open tunnel would keep a socket and a
    // connection to the service alive for a client that is gone.
    socket.on("close", teardown);
    upstream.on("close", teardown);
  });

  return closeTunnels;
};
