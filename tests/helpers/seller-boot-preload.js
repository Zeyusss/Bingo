// Loaded in the child process before seller-service's entry point.
//
// Two jobs. First, resolve the repo's "@packages/*" aliases the way jest's
// moduleNameMapper does, so a plain node process can run a TS entry point.
// Second, stub every import that opens a connection or reads unrelated config at
// import time (imagekit, prisma, the job registry, the route table), so what
// actually executes is main.ts's own body: requireEnv, express(), and the
// module-scope TRUST_PROXY ladder. The ladder and express stay real - the
// question this answers is whether the real entry point throws before it mounts.
const fs = require("fs");
const path = require("path");
const Module = require("module");

const root = path.resolve(__dirname, "../..");

const withExtension = (candidate) => {
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    if (fs.existsSync(candidate + ext)) return candidate + ext;
  }
  return candidate;
};

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@packages/")) {
    request = withExtension(path.join(root, "packages", request.slice("@packages/".length)));
  } else if (request.startsWith("apps/") || request.startsWith("packages/")) {
    request = withExtension(path.join(root, request));
  }
  return resolveFilename.call(this, request, ...rest);
};

const stub = () => {
  const fn = function () {
    return stub();
  };
  return new Proxy(fn, {
    get: (_target, property) => {
      if (property === "__esModule") return true;
      if (property === "default") return stub();
      return stub();
    },
    apply: () => stub(),
    construct: () => stub(),
  });
};

const isStubbed = (request) =>
  (request.startsWith("@packages/") && request !== "@packages/utils/trust-proxy") ||
  request === "./routes/seller.routes" ||
  request === "./jobs/shop-deletion.job";

const load = Module._load;
Module._load = function (request, ...rest) {
  if (isStubbed(request)) return stub();
  return load.call(this, request, ...rest);
};
