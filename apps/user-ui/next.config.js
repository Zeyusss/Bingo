//@ts-check

const { composePlugins, withNx } = require("@nx/next");

/**
 * @type {import('@nx/next/plugins/with-nx').WithNxOptions}
 **/
// Where the UI dev/prod server proxies /api calls. Read when the Next config
// loads (build time for a production build), so set it before `next build`.
const API_GATEWAY_URL = (process.env.API_GATEWAY_URL || "http://localhost:8080").replace(/\/+$/, "");

// A deployment that lost the publishable key is not a broken site - the card
// form does not mount, the checkout keeps its card-unavailable sentence and cash
// on delivery still works - but nobody would ever learn why card payments
// stopped. Say it once, at startup, naming the key. Logged rather than thrown:
// a marketplace that still takes cash on delivery beats an outage over a
// payment misconfiguration.
// Only in a production build: a dev box without card payments is not news.
// The sentence says the state is expected when card payments are not
// configured, because the browser-check workflow builds and starts this app
// with no key on purpose - it exercises the card-unavailable branch - and a
// message that reads like a fault invites the next person to silence it by
// putting a dummy key back.
if (!process.env.NEXT_PUBLIC_STRIPE_PUBLIC_KEY && process.env.NODE_ENV === "production") {
  console.error(
    "[checkout] Card payments are not configured for this build: NEXT_PUBLIC_STRIPE_PUBLIC_KEY is unset, so the card form will not mount and buyers see the card-unavailable state. Expected when this environment does not take card payments; cash on delivery still works.",
  );
}

const nextConfig = {
  // The contact route's limiter imports the repo's shared Redis counter, which
  // imports the structured logger, which imports kafkajs. Both are Node clients
  // that have no business in a server bundle, and Next only externalises the
  // packages on its own list - neither of these is on it. Left out, the route
  // chunk carries a Kafka client to count five messages.
  serverExternalPackages: ["ioredis", "kafkajs"],
  // Basic security headers for every page. No CSP yet: the inline scripts
  // and third party widgets in use need a nonce setup first.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  // Use this to set Nx-specific options
  // See: https://nx.dev/recipes/next/next-config-setup
  nx: {},
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "ik.imagekit.io",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "images.pexels.com",
        pathname: "/**",
      },
    ],
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${API_GATEWAY_URL}/api/:path*`,
      },
      {
        source: "/product/api/:path*",
        destination: `${API_GATEWAY_URL}/product/api/:path*`,
      },
      {
        source: "/seller/api/:path*",
        destination: `${API_GATEWAY_URL}/seller/api/:path*`,
      },
      {
        source: "/order/api/:path*",
        destination: `${API_GATEWAY_URL}/order/api/:path*`,
      },
      {
        source: "/admin/api/:path*",
        destination: `${API_GATEWAY_URL}/admin/api/:path*`,
      },
      {
        source: "/chatting/api/:path*",
        destination: `${API_GATEWAY_URL}/chatting/api/:path*`,
      },
      {
        source: "/recommendation/api/:path*",
        destination: `${API_GATEWAY_URL}/recommendation/api/:path*`,
      },
    ];
  },
};

const plugins = [withNx];

module.exports = composePlugins(...plugins)(nextConfig);
