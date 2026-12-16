import type { IncomingMessage, Server } from "http";
import net from "net";
import type { Duplex } from "stream";

// Two sockets in this platform have to reach a private service through the one
// door DEPLOY.md allows, and the HTTP proxy cannot carry either: the buyer's and
// seller's chat socket, and the admin console's log stream. express-http-proxy
// forwards a request and its response, while a WebSocket asks the server to stop
// parsing HTTP at the upgrade and hand over the connection. The gateway
// therefore answers those upgrades itself, as tunnels: the request is forwarded
// to the service as it arrived, and from the 101 onward the two sockets are
// joined and the gateway reads nothing that passes through them.
//
// A tunnel rather than `ws: true` on a proxy library: a WebSocket connection is
// one TCP connection that happens to begin with an HTTP request, so forwarding
// it is writing that request upstream and then copying bytes both ways. The
// library that would do it for us is not a dependency of this app, and nothing
// else on the gateway needs it, so the forty lines below are cheaper than a
// package - and they keep the handshake byte for byte, which is the thing a
// rewriting proxy gets wrong first.
//
// Closed by default, and that is the property to keep. A route is a path and a
// target named here; an upgrade on any other path is closed without an answer,
// which is what the gateway did before any of this existed. Widening this into a
// general-purpose upgrade proxy would take away the reason it is safe: nothing
// arrives at a private service through the gateway that this table does not name.

export type WebSocketRoute = {
  /** What the route is, for the log lines a refusal or a failure writes. */
  name: string;
  /** The path the gateway owns for it, matched exactly or as a path prefix. */
  path: string;
  /** Where the service behind it listens. Plain http: these are private services. */
  target: string;
};

// The two paths the gateway owns. Kept here rather than written at the call site
// because the specs and the tunnels must agree about them.
export const CHAT_SOCKET_PATH = "/chatting";
export const LOG_SOCKET_PATH = "/logs";

// A service that accepts the connection and never answers must not hold the
// client open: the same reason every HTTP mount carries a timeout. This one only
// covers the wait for the connection and the handshake - once the tunnel is
// established the connection is the client's and it lives as long as its
// session does.
const CONNECT_TIMEOUT_MS = 10_000;

// 502 in the same shape the HTTP mounts answer with, so a socket that fails
// because the service is down reads as a gateway failure in a network panel
// instead of as a silent close.
const UPSTREAM_UNREACHABLE_RESPONSE =
  "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

const ownsPath = (url: string, path: string): boolean => {
  const withoutQuery = url.split("?")[0];
  return withoutQuery === path || withoutQuery.startsWith(`${path}/`);
};

// The request as it arrived, rendered back into the bytes the upstream parses.
// `rawHeaders` keeps the order and the spelling the client sent, which is what
// the upstream's parser expects to see, and nothing is added or rewritten here:
// both services authenticate the socket from the cookie on this request and
// refuse an Origin they do not know, so a header changed here would be a
// decision taken for the client rather than about it.
const renderUpgradeRequest = (request: IncomingMessage): string => {
  const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`];
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
};

type ResolvedRoute = WebSocketRoute & { host: string; port: number };

const resolve = (route: WebSocketRoute): ResolvedRoute | null => {
  let target: URL;
  try {
    target = new URL(route.target);
  } catch {
    console.error(
      `[api-gateway] the ${route.name} socket route has a target that is not a URL ("${route.target}"); its upgrades will be refused.`,
    );
    return null;
  }
  if (target.protocol !== "http:") {
    // The services behind the gateway are plain HTTP on a private network
    // (DEPLOY.md 1a). A TLS upstream would need a second connection type here,
    // and a socket that silently failed to connect is worse than one the log
    // says was refused.
    console.error(
      `[api-gateway] the ${route.name} socket route points at ${target.protocol}//; it needs the service's plain http address, so its upgrades will be refused.`,
    );
    return null;
  }
  return { ...route, host: target.hostname, port: Number(target.port || 80) };
};

type Tunnel = { client: Duplex; upstream: net.Socket };

/**
 * Answers the upgrades this gateway owns on its own HTTP server and tunnels each
 * to the service behind it. Returns the function that closes the tunnels it
 * opened, for graceful shutdown: `server.close()` ends the listener but not a
 * connection that left HTTP behind.
 */
export const installWebSocketUpgrades = (
  server: Server,
  routes: WebSocketRoute[],
): (() => void) => {
  const owned = routes.map(resolve).filter((route): route is ResolvedRoute => route !== null);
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
    const route = owned.find((candidate) => ownsPath(url, candidate.path));
    if (!route) {
      // No route upgrades here. The socket is closed without an answer, exactly
      // as it was before this listener existed: this adds doors, it does not
      // open one.
      console.warn(
        `[api-gateway] closed an upgrade on ${url.split("?")[0]}: no route upgrades there`,
      );
      socket.destroy();
      return;
    }

    const upstream = net.connect({ host: route.host, port: route.port });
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
        `[api-gateway] the ${route.name} service did not answer an upgrade on ${route.host}:${route.port} within ${CONNECT_TIMEOUT_MS}ms`,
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
        `[api-gateway] ${route.name} socket upstream ${route.host}:${route.port} failed:`,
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
