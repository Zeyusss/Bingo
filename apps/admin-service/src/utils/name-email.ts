// Admin edits of a name or email: strings only, a plain email shape, sane length.
// Returns an error message, or null when fine. Missing fields are fine (they stay as they are).
export function checkNameEmail(body: { name?: unknown; email?: unknown }): string | null {
  const { name, email } = body;
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.length > 100) {
      return "Name must be 1 to 100 characters";
    }
  }
  if (email !== undefined) {
    if (
      typeof email !== "string" ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return "Email isn't valid";
    }
  }
  return null;
}
