//@ts-check

const { composePlugins, withNx } = require("@nx/next");

/**
 * @type {import('@nx/next/plugins/with-nx').WithNxOptions}
 **/
// Where the UI dev/prod server proxies /api calls. Read when the Next config
// loads (build time for a production build), so set it before `next build`.
const API_GATEWAY_URL = (process.env.API_GATEWAY_URL || "http://localhost:8080").replace(/\/+$/, "");

const nextConfig = {
  // The login form is the root page, and nothing serves /login: a session that
  // expires and redirects there, or a bookmark, landed on a Next 404. This sends
  // /login to the form instead of adding a second copy of it.
  async redirects() {
    return [{ source: "/login", destination: "/", permanent: false }];
  },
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
      // The cron jobs page reads each job-running service's /health for the one
      // number only that process can answer: how many job records it failed to
      // write since it started. The gateway already proxies these paths.
      {
        source: "/order/health",
        destination: `${API_GATEWAY_URL}/order/health`,
      },
      {
        source: "/product/health",
        destination: `${API_GATEWAY_URL}/product/health`,
      },
      {
        source: "/seller/health",
        destination: `${API_GATEWAY_URL}/seller/health`,
      },
    ];
  },
};

const plugins = [
  // Add more Next.js plugins to this list if needed.
  withNx,
];

module.exports = composePlugins(...plugins)(nextConfig);
