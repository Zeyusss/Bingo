// The chat guard: one pure pass over a message before it can become a row.
//
// Layers run cheapest and most certain first, so the reason the sender reads is the most specific
// one true of their message. A phone number gives "phone numbers can't be sent"; an insult gives
// "language we don't allow". The order is the explanation, not just an optimisation.
//
// Fail policy: a guard that throws allows the message and says so. Blocking every message because a
// rule file is malformed turns a bug into a platform-wide chat outage; allowing one costs one
// message that admins can already see and retract. The verdict carries `degraded: true` so the
// caller can alarm rather than lose the fact.
import { arabicKey, contactText, francoKey, latinKey, baseForm } from "./normalise";
import {
  ADDRESSED_INSULTS,
  ADDRESS_PREFIXES,
  ABUSE_ARABIC,
  ABUSE_ENGLISH,
  ABUSE_FRANCO,
  ALLOW,
  PAYLOAD_PATTERNS,
  RULESET_VERSION,
  allowedHosts,
  type GuardEnv,
} from "./rules";

export type GuardLayer = "contact" | "payload" | "abuse";

export type GuardVerdict =
  | { allowed: true; degraded?: true }
  | {
      allowed: false;
      layer: GuardLayer;
      ruleId: string;
      rulesetVersion: string;
      /** The reason the sender reads. Plain, short, and about the thing to remove. */
      reason: string;
      /** What fired, as it appeared in the message. Never shown to the receiver. */
      matchedSpan: string;
    };

/** Thrown by a writer that must not store a refused message. Carries the verdict for the caller. */
export class ChatBlockedError extends Error {
  readonly verdict: Extract<GuardVerdict, { allowed: false }>;
  constructor(verdict: Extract<GuardVerdict, { allowed: false }>) {
    super(verdict.reason);
    this.name = "ChatBlockedError";
    this.verdict = verdict;
  }
}

export const REASONS: Record<string, string> = {
  "contact:email": "Email addresses can't be sent in chat. Keep the sale on Bingo so you're covered.",
  "contact:link": "Links to other sites can't be sent in chat. Share the Bingo link instead.",
  "contact:phone": "Phone numbers can't be sent in chat. Keep the sale on Bingo so you're covered.",
  "payload:shape": "That looks like code rather than a message. Send it as plain text.",
  "abuse:word": "That message contains language we don't allow. Please rephrase it.",
};

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/u;
// The tail must be a real top-level domain, or a known second-level one: without that list
// "process.env" and "file.ts" read as links, and refusing a developer's sentence for naming a file
// is the kind of false positive that gets a filter switched off.
const TLDS = new Set(
  ("com net org io me ly co eg sa ae uk de fr tr ru info xyz shop store link site online app dev " +
    "shop eg com.eg net.eg org.eg me.uk").split(" "),
);
const URL_LIKE = /(?:https?:\/\/|www\.)[^\s]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/giu;

// Ten digits, not eight. An Egyptian mobile is eleven with its leading 0 (010/011/012/015), so ten
// catches every mobile and every +20 form, while a coupon code of eight digits is a real thing a
// buyer pastes into chat and refusing one is a sale lost. The cost of the threshold is a landline
// written without its area code, which passes: a landline in a chat is a weaker signal than a mobile,
// and the two rules that follow still catch one written with a country code or a leading 00.
const PHONE_RUN = /(?:\+|00)?\d{10,}/u;
const SHORT_PHONE_WITH_CODE = /(?:\+20|0020|\+1|\+44|\+966|\+971)\d{7,}/u;

let warnedHosts = false;
const warnUnconfiguredHosts = () => {
  if (warnedHosts) return;
  warnedHosts = true;
  console.error(
    "chat guard: no CHAT_ALLOWED_HOSTS or FRONTEND_URL is configured, so every link is refused. Set one of them to the platform's own host.",
  );
};

/** Whether a deploy named the hosts a message may contain. Read from the same two places. */
export const hostsAreConfigured = (env: GuardEnv = process.env): boolean =>
  Boolean((env.CHAT_ALLOWED_HOSTS ?? "").trim() || (env.FRONTEND_URL ?? "").trim());

const hostAllowed = (host: string, allowed: string[]): boolean => {
  const bare = host.toLowerCase().replace(/^www\./, "");
  return allowed.some((entry) => bare === entry || bare.endsWith(`.${entry}`));
};

const linkOut = (text: string, allowed: string[]): string | null => {
  URL_LIKE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_LIKE.exec(text)) !== null) {
    const candidate = match[0].replace(/[),.;!?]+$/u, "");
    // `wa.me`, `t.me`, `bit.ly` and every bare domain reach here. A path with no host ("and/or")
    // never does: the pattern needs a dot and a two-letter tail.
    const host = candidate.replace(/^https?:\/\//u, "").replace(/^www\./u, "").split(/[/?#]/u)[0];
    if (!host.includes(".")) continue;
    const tld = host.split(".").pop() ?? "";
    if (!TLDS.has(tld)) continue;
    if (!hostAllowed(host, allowed)) return candidate;
  }
  return null;
};

// An insult in Egyptian Arabic is the word addressed at a person. The prefix is what makes it one,
// so the four words that are ordinary on their own are refused only in this shape (see rules.ts).
const addressedPattern = (): RegExp =>
  new RegExp(
    `(?:^|[^\\p{L}])(?:${ADDRESS_PREFIXES.join("|")})\\s+(?:${ADDRESSED_INSULTS.join("|")})(?:[^\\p{L}]|$)`,
    "u",
  );

const abuseHit = (text: string): { word: string; span: string } | null => {
  // One haystack per key space, and each list is read in the space it was written in. Franco is not
  // transliterated into Arabic: the digits are letters there, and mapping them would collide with
  // English ("3ars" would read as "ears").
  const haystacks = {
    arabic: arabicKey(text),
    franco: francoKey(text),
    latin: latinKey(text),
  };
  const allowKeys = ALLOW.map((word) => ({
    arabic: arabicKey(word),
    franco: francoKey(word),
    latin: latinKey(word),
  }));

  const check = (words: string[], keyOf: (word: string) => string, space: "arabic" | "franco" | "latin") => {
    const haystack = haystacks[space];
    for (const word of words) {
      const key = keyOf(word);
      if (!key) continue;
      if (!haystack.includes(key)) continue;
      // The allow-list is checked per hit, not globally: a message may carry "classic" and an
      // insult, and the first must not excuse the second.
      const excused = allowKeys.some(
        (allow) => allow[space].includes(key) && haystack.includes(allow[space]),
      );
      if (excused) continue;
      // Very short keys ("كس", "زب", "kos") are the false-positive class, so they must sit at a
      // word edge in the original text rather than inside a longer word.
      if (key.length <= 3) {
        const bounded = new RegExp(`(^|[^\\p{L}])${key}([^\\p{L}]|$)`, "u");
        if (!bounded.test(haystack)) continue;
      }
      return { word, span: word };
    }
    return null;
  };

  // Before the lists, and on the folded text: "انت لبوة" has to be refused while "اللبوة" is not.
  const addressed = baseForm(text).match(addressedPattern());
  if (addressed) return { word: addressed[0], span: addressed[0] };

  return (
    check(ABUSE_ARABIC, arabicKey, "arabic") ??
    check(ABUSE_FRANCO, francoKey, "franco") ??
    check(ABUSE_ENGLISH, latinKey, "latin")
  );
};

/**
 * Screen one message. Pure, synchronous, and total: every input gets a verdict, and an input the
 * guard could not read gets `allowed: true` with `degraded: true`.
 */
export const screenMessage = (
  raw: string,
  options: { allowedHosts?: string[]; env?: GuardEnv } = {},
): GuardVerdict => {
  try {
    const text = typeof raw === "string" ? raw : "";
    const env = options.env ?? process.env;
    const allowed = options.allowedHosts ?? allowedHosts(env);
    // Whether anybody configured a host at all. With no configuration every link is refused, which
    // is the right direction - a deploy that forgot the variable blocks links rather than opening
    // the door - but it is a configuration fault and has to be loud, once per process, rather than
    // looking like a filter that simply dislikes links.
    const configured = Boolean(options.allowedHosts?.length) || hostsAreConfigured(env);

    // Layer 1: contact and links. Recall matters here: a miss is a sale that leaves the platform,
    // and a false positive costs one message that comes back in the composer with a reason.
    const contact = contactText(text);
    const email = contact.match(EMAIL);
    if (email) {
      return {
        allowed: false,
        layer: "contact",
        ruleId: "contact:email",
        rulesetVersion: RULESET_VERSION,
        reason: REASONS["contact:email"],
        matchedSpan: email[0],
      };
    }
    const link = linkOut(contact, allowed);
    if (link) {
      if (!configured) warnUnconfiguredHosts();
      return {
        allowed: false,
        layer: "contact",
        ruleId: "contact:link",
        rulesetVersion: RULESET_VERSION,
        reason: REASONS["contact:link"],
        matchedSpan: link,
      };
    }
    const phone = contact.match(SHORT_PHONE_WITH_CODE) ?? contact.match(PHONE_RUN);
    if (phone) {
      return {
        allowed: false,
        layer: "contact",
        ruleId: "contact:phone",
        rulesetVersion: RULESET_VERSION,
        reason: REASONS["contact:phone"],
        matchedSpan: phone[0],
      };
    }

    // Layer 2: the shape of a technical payload. Narrow on purpose: talking about code is ordinary
    // chat between two developers, and React escapes text on the way out.
    for (const { id, pattern } of PAYLOAD_PATTERNS) {
      const hit = baseForm(text).match(pattern);
      if (hit) {
        return {
          allowed: false,
          layer: "payload",
          ruleId: `payload:${id}`,
          rulesetVersion: RULESET_VERSION,
          reason: REASONS["payload:shape"],
          matchedSpan: hit[0],
        };
      }
    }

    // Layer 3: abuse, last, so a phone number or a link wins the explanation.
    const abuse = abuseHit(text);
    if (abuse) {
      return {
        allowed: false,
        layer: "abuse",
        ruleId: "abuse:word",
        rulesetVersion: RULESET_VERSION,
        reason: REASONS["abuse:word"],
        matchedSpan: abuse.span,
      };
    }

    return { allowed: true };
  } catch (error) {
    console.error("chat guard: a screen failed, so the message was allowed", error);
    return { allowed: true, degraded: true };
  }
};

export { RULESET_VERSION, allowedHosts };
export type { GuardEnv };
