// How long a refresh session lives, per role.
//
// The buyer and seller sessions keep the seven days they have always had. The admin
// session is twelve hours: the account that moves money, decides cases and pays sellers
// should not stay signed in for a week on a laptop that gets closed, and a shift is the
// unit an operator thinks in. Twelve hours is long enough that nobody meets the end of it
// mid-task, and short enough that a session found on a borrowed machine tomorrow morning
// is already dead.
//
// The cookie's maxAge is derived from the same number, so the browser drops the cookie
// when the key behind it expires instead of presenting a dead one for days. A role added
// here without a cookie name still gets the seven-day default; the admin case is the one
// that differs.
export type RefreshRole = "user" | "seller" | "admin";

export const DEFAULT_REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
export const ADMIN_REFRESH_TTL_SECONDS = 12 * 60 * 60;

export const REFRESH_TTL_SECONDS_BY_ROLE: Record<RefreshRole, number> = {
  user: DEFAULT_REFRESH_TTL_SECONDS,
  seller: DEFAULT_REFRESH_TTL_SECONDS,
  admin: ADMIN_REFRESH_TTL_SECONDS,
};

export const refreshTtlSeconds = (role: string): number =>
  REFRESH_TTL_SECONDS_BY_ROLE[role as RefreshRole] ?? DEFAULT_REFRESH_TTL_SECONDS;
