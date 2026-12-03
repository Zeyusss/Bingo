// Prisma's MongoDB connector hands `contains` / `startsWith` / `endsWith`
// values to the query engine, which builds a regex from the raw string
// without escaping it (prisma/prisma#18803). A user-supplied "(" or ".*" is
// therefore a regex, not text: an unbalanced group can fail the query and a
// crafted pattern can make it expensive. Escape every user-controlled value
// so it always matches literal text.
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
