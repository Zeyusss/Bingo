// Shop profile text from a request: plain strings of a sane size, a web address
// that is http(s), and a short list of category names.
// Returns an error message, or null when fine. Missing optional fields are fine.
export function checkShopFields(body: any): string | null {
  const limits: Record<string, number> = { name: 100, bio: 1000, address: 300, opening_hours: 200 };
  for (const [field, max] of Object.entries(limits)) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > max) {
      return `Shop ${field.replace("_", " ")} must be 1 to ${max} characters of text`;
    }
  }
  const { website, category } = body;
  if (website !== undefined && website !== null && website !== "") {
    if (typeof website !== "string" || website.length > 300 || !/^https?:\/\/[^\s]+$/i.test(website.trim())) {
      return "Website must start with http:// or https://";
    }
  }
  if (category !== undefined) {
    const list = Array.isArray(category) ? category : [category];
    if (
      list.length === 0 ||
      list.length > 10 ||
      !list.every((c: unknown) => typeof c === "string" && c.trim() !== "" && c.length <= 60)
    ) {
      return "Shop category isn't valid";
    }
  }
  return null;
}
