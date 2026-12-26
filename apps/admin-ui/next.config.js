//@ts-check

const { composePlugins, withNx } = require("@nx/next");

/**
 * @type {import('@nx/next/plugins/with-nx').WithNxOptions}
 **/
// Where the UI dev/prod server proxies /api calls. Read when the Next config
// loads (build time for a production build), so set it before `next build`.
const API_GATEWAY_URL = (process.env.API_GATEWAY_URL || "http://localhost:8080").replace(/\/+$/, "");

// A `NEXT_PUBLIC_` variable is inlined at build time, and an unset one does not fail the build: it
// becomes the literal string "undefined" in the bundle. So a page that builds a URL from
// process.env.NEXT_PUBLIC_SERVER_URL and a path compiles to "/undefined/api/login-user", ships,
// renders, and sends every call to a host that does not exist - no compile error, no warning, no
// runtime error. The build refuses here instead, because this is the only place that
// can stop it: a throw inside a page would fire in the browser, where nobody reads it.
//
// The list is the variables whose absence makes this app call a wrong address. A variable whose
// absence only disables a feature is a different class and stays out of it - NEXT_PUBLIC_STRIPE_PUBLIC_KEY
// is the neighbouring case, and this file logs rather than throws for it, deliberately: a
// marketplace that still takes cash on delivery beats an outage over a payment misconfiguration.
const REQUIRED_PUBLIC_URL_VARS = [
  "NEXT_PUBLIC_SERVER_URI",
  "NEXT_PUBLIC_USER_UI_LINK",
];
// What is missing, given an environment. A variable is missing when it is unset, empty, or set to
// one of the two words JavaScript writes when a value is not there: Next inlines the text as
// written, so `NEXT_PUBLIC_X=undefined` bakes the word into every URL that interpolates it and a
// build that exported the string rather than the address shipped `/undefined/signup` in the user
// UI. The empty check alone passed that build, which is why this asks about the words too.
const missingPublicUrlVars = (env) =>
  REQUIRED_PUBLIC_URL_VARS.filter((name) => {
    const value = String(env[name] ?? "").trim();
    return value === "" || value === "undefined" || value === "null";
  });
if (process.env.NODE_ENV === "production") {
  const missing = missingPublicUrlVars(process.env);
  if (missing.length > 0) {
    throw new Error(
      `[build] ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} unset, empty, or set ` +
        'to the literal string "undefined" or "null". Next inlines NEXT_PUBLIC_ values at build ' +
        "time, so such a value becomes that word inside every URL that interpolates it. Set it " +
        "before `next build`.",
    );
  }
}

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
// Exported for the unit case that pins the six inputs: the build throws before this line is
// reached, so a caller has to be able to ask the predicate directly.
module.exports.missingPublicUrlVars = missingPublicUrlVars;
