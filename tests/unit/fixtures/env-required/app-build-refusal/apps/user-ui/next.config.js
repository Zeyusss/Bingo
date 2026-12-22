// The app refuses at build time over the variable its own code requires.
const REQUIRED_PUBLIC_URL_VARS = ["NEXT_PUBLIC_SERVER_URL"];
if (process.env.NODE_ENV === "production") {
  const missing = REQUIRED_PUBLIC_URL_VARS.filter((name) => String(process.env[name] ?? "").trim() === "");
  if (missing.length > 0) throw new Error(`[build] ${missing.join(", ")} unset`);
}
module.exports = {};
