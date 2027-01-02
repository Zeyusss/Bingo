// The starter bundle. A list is data, not code, and it carries its own version so a refusal can say
// which bundle fired - a bad rule is then identifiable in the admin view and reversible.
//
// Curated on purpose. The published Arabic lists are thin (the LDNOOBW Arabic file is 38 entries)
// and the Franco ones are Latin-script only, so v1 ships a starter list in one skeleton space
// (see normalise.ts) with an allow-list beside it. The allow-list is not decoration: it is the
// record of the false positives that would otherwise be re-discovered as complaints.
export const RULESET_VERSION = "chat-guard/v1";

// What the list leaves out, and why. These were in the first bundle and were removed after reading it
// against ordinary marketplace chat:
//   زبالة / zebala  - "trash". A buyer arranging a return writes "هروح أرميها في الزبالة", and the
//                     garbage truck is الزبالة too. Ordinary word, not an insult.
//   وسخ            - "dirty". Used literally about clothes, dishes and the weather far more often
//                     than as an insult, and when it is one it is mild.
//   حقير            - "despicable", and also "paltry" in ordinary use ("مبلغ حقير"). Mild enough
//                     that a report is unlikely, common enough that a refusal is.
//   لبوة / labwa    - "lioness". A real animal and a nickname; the insult is the phrase, not the word.
// The rule of thumb the list is now cut to: a word stays if a person would report it, and goes if a
// person would use it without meaning harm. Over-blocking costs more trust than a missed insult.

/** Words refused for abuse. Written in the script people type them in; matching folds both sides. */
export const ABUSE_ARABIC: string[] = [
  "شرموط",
  "شرموطة",
  "قحبة",
  "قحبه",
  "عرص",
  "خول",
  "خولات",
  "عاهرة",
  "عاهره",
  "كس",
  "طيز",
  "زب",
  "زبي",
  "خرا",
  "خرة",
  "خره",
  "ابن الكلب",
  "ابن الشرموطة",
];

/** The same words as Egyptians type them in Latin script. Stored in Franco, folded to Arabic. */
export const ABUSE_FRANCO: string[] = [
  "sharmot",
  "sharmota",
  "2ahba",
  "2ahbeh",
  "3ars",
  "khawal",
  "khawala",
  "3ahira",
  "kos",
  "teez",
  "zeb",
  "zeby",
  "khara",
];

/** English abuse. Matched on the Latin skeleton, so "sh1t" and "shiiit" are the same word. */
export const ABUSE_ENGLISH: string[] = [
  "fuck",
  "fucking",
  "fucker",
  "motherfucker",
  "shit",
  "bullshit",
  "bitch",
  "asshole",
  "bastard",
  "cunt",
  "dick",
  "whore",
  "slut",
  "retard",
  "retarded",
];

/**
 * The four words above, refused only when they are addressed at a person.
 *
 * "انت لبوة" and "يا حقير" are what a person reports; "اللبوة في حديقة الحيوان", "المبلغ حقير" and
 * "الهدوم وسخة" are what a person writes without meaning anything by them. The difference is the
 * addressing word, so that is the unit of matching: the bare words stay allowed and every addressed
 * form is refused. Spellings are the folded ones, because matching happens after baseForm.
 */
export const ADDRESS_PREFIXES: string[] = ["انت", "انتي", "انتم", "يا"];

export const ADDRESSED_INSULTS: string[] = [
  "لبوه", // لبوة
  "حقير",
  "حقيره", // حقيرة
  "حقيرين", // حقيرين - the plural, which is how a group is addressed
  "وسخ",
  "وسخه", // وسخة
  "وسخين", // وسخين
  "زباله", // زبالة
  "زبالين", // زبالين
];

/**
 * Words that must never be refused, in the skeleton space they would otherwise match in. Every
 * entry here is a false positive someone would otherwise meet: the substring case ("ass" inside
 * "classic" and "assess"), the dialect case the research names, and the ordinary word that shares
 * a skeleton with an insult.
 */
export const ALLOW: string[] = [
  "classic",
  "assess",
  "assessment",
  "assistant",
  "pass",
  "bass",
  "compass",
  "cucumber",
  "document",
  "scunthorpe",
  "shiitake",
  "باكس",
  "كسبرة", // coriander: "كس" inside an ordinary word
  "كسبره",
  "زبيب", // raisins: "زب" inside an ordinary word
  "زبادي", // yoghurt
];

/**
 * Hosts a message may name. Read from configuration rather than written here: this tree has no
 * canonical public domain (the example env names a localhost frontend and the admin addresses use
 * `bingo.com`), and a host guessed in code would be a fact nobody deployed. `CHAT_ALLOWED_HOSTS` is
 * a comma-separated list; the host of `FRONTEND_URL` is added when it has one.
 */
/**
 * The environment keys this package reads, and no more.
 *
 * Typed as the subset rather than `NodeJS.ProcessEnv` on purpose: a caller that wants to override
 * one host should not have to invent a NODE_ENV to satisfy a type, and a signature should say what
 * the function reads rather than what the platform happens to hand it. `process.env` still satisfies
 * this structurally, so the default needs no cast.
 */
export type GuardEnv = {
  FRONTEND_URL?: string;
  CHAT_ALLOWED_HOSTS?: string;
  // An index signature beside the two named keys, and it is load-bearing: a type whose properties are
  // all optional is a "weak" type, and TypeScript refuses an assignment from something that shares
  // none of them - which is exactly `process.env`, whose own shape is an index signature and no
  // FRONTEND_URL. Without this line the default argument is TS2559 in every project that compiles
  // this file. With it, the two named keys still say what the package reads.
  [key: string]: string | undefined;
};

export const allowedHosts = (env: GuardEnv = process.env): string[] => {
  const hosts = new Set<string>();
  for (const entry of (env.CHAT_ALLOWED_HOSTS ?? "").split(",")) {
    const host = entry.trim().toLowerCase();
    if (host) hosts.add(host);
  }
  try {
    const frontend = env.FRONTEND_URL ? new URL(env.FRONTEND_URL).hostname.toLowerCase() : "";
    if (frontend) hosts.add(frontend);
  } catch {
    // A malformed URL is not a reason to refuse every message: the list it would have added to is
    // simply the configured one.
  }
  hosts.add("localhost");
  return [...hosts];
};

/** Shapes that are code rather than a message. Narrow on purpose: talking about code is allowed. */
export const PAYLOAD_PATTERNS: Array<{ id: string; pattern: RegExp }> = [
  { id: "script-tag", pattern: /<\s*\/?\s*script\b/iu },
  { id: "event-handler", pattern: /\bon[a-z]{3,}\s*=/iu },
  { id: "js-scheme", pattern: /\b(?:javascript|vbscript)\s*:/iu },
  { id: "data-scheme", pattern: /\bdata\s*:\s*text\/html/iu },
  { id: "template-injection", pattern: /\{\{|\$\{/u },
  { id: "base64-blob", pattern: /[A-Za-z0-9+/]{120,}={0,2}/u },
];
