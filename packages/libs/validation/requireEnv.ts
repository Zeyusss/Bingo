// Startup config validation. A service that is missing a required variable
// fails fast here with a clear message instead of serving 500s or 403s on
// every request (missing JWT secret, missing database URL, and so on).
export const requireEnv = (...names: string[]): void => {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}`,
    );
  }
};
