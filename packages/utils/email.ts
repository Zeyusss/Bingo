// An email address is an identifier, so its case is not part of it.
//
// One helper, used by every place that reads or writes an address as an identifier: the three
// login lookups, the two registration writes, the account-attempt counter, the password-reset key
// and the two admin-service routes that change a role. It existed in three shapes before this -
// `scripts/lib/create-admin.js` lowercased before it wrote the row, the attempt counter and the
// reset key lowercased before they built a Redis key, and every login lookup used whatever was
// typed. So an admin row was always lowercase and could not be signed into with a capital, while
// a buyer who registered with a capital was stored that way and could only be signed into with
// that capital.
//
// Trim as well as lowercase, because a trailing space from a paste is the same defect: the
// identifier differs from itself and nothing tells the person which copy is real.
//
// A non-string is not a crash here. `String(email ?? "")` means an absent address normalises to
// the empty string, which every caller already rejects as "email and password are required"
// rather than turning a missing field into a 500. The script's copy is the same expression for
// the same reason, and tests/unit/email-normalisation.spec.ts is what holds the two together.
export const normaliseEmail = (email: unknown) => String(email ?? "").trim().toLowerCase();

// What one address resolved to. Three answers, and the third is the reason this is a union
// rather than a nullable row.
export type AddressLookup<T> =
  // Nothing holds this address, in any spelling.
  | { kind: "none"; normalised: string }
  // Exactly one row does.
  | { kind: "one"; row: T; stored: string; normalised: string }
  // More than one row does, differing only in case or surrounding space. Which of them is the
  // real account is a person's decision with the rows in front of them, so no caller may pick.
  | { kind: "many"; rows: T[]; normalised: string };

// The two queries a caller supplies, so the rule below is written once and used against `users`
// and `sellers` without a second copy of either clause.
export type AddressQueries<T> = {
  // An equality on the stored normalised field. This is the ordinary lookup: indexed, no regex,
  // and it is what makes the spelling question disappear rather than papering over it. It asks
  // for TWO rows, and that is not an optimisation to be trimmed: the unique index this field
  // carries is sparse, so a row written before the index existed can carry no value and two rows
  // can carry the same one until the backfill has run. A query that returns one row cannot tell
  // one from two, and the refusal below would then never run on the path that matters.
  byNormalised: (normalised: string) => Promise<T[]>;
  // A row written before that field existed holds no value in it, so the equality above cannot
  // see it. This asks for the exact stored address in every spelling such a row can hold - the
  // normalised form, the typed form trimmed, and the typed form as it arrived - which is why it
  // can match two rows and why the refusal below exists.
  byStoredEmail: (forms: string[]) => Promise<T[]>;
};

export const findByAddress = async <T extends { email?: string | null }>(
  queries: AddressQueries<T>,
  typed: unknown,
): Promise<AddressLookup<T>> => {
  const normalised = normaliseEmail(typed);
  if (!normalised) return { kind: "none", normalised };
  const indexed = await queries.byNormalised(normalised);
  if (indexed.length > 1) return { kind: "many", rows: indexed, normalised };
  if (indexed.length === 1) {
    const row = indexed[0];
    const stored = typeof row.email === "string" ? row.email : normalised;
    return { kind: "one", row, stored, normalised };
  }
  // Three spellings, deduplicated: the normalised form, the typed form trimmed, and the typed
  // form exactly as it arrived. The third is not redundant - a row stored as "zeyad@example.com "
  // with a stray trailing space is reachable only by that exact string, which is what the base
  // code's exact match did, and dropping it would be a regression for those rows.
  const typedRaw = String(typed ?? "");
  const typedTrimmed = typedRaw.trim();
  const forms = [...new Set([normalised, typedTrimmed, typedRaw].filter(Boolean))];
  const legacy = await queries.byStoredEmail(forms);
  if (legacy.length === 0) return { kind: "none", normalised };
  if (legacy.length > 1) return { kind: "many", rows: legacy, normalised };
  const row = legacy[0];
  // The form this row is stored in. It is the filter of a converging write, so it is deliberately
  // not normalised: it is the value being replaced.
  const stored = typeof row.email === "string" ? row.email : normalised;
  return { kind: "one", row, stored, normalised };
};

// The ids of the rows an ambiguous address matched, for the log line that has to name them.
export const collisionIds = (rows: { id?: unknown }[]): string =>
  rows.map((row) => String(row?.id ?? "?")).join(", ");
