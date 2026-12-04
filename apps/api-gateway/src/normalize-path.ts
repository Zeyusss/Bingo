// Express matches routes without case and ignores a trailing slash, so
// /LOGIN-USER and /login-user/ reach the same handler as /login-user. Limiters
// that look a path up by name must normalise it the same way.
export const normalizeRoutePath = (path: string) => path.toLowerCase().replace(/\/+$/, "");
