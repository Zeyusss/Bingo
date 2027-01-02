// One skeleton space for Arabic, Franco and English.
//
// The word list is the cheap part of a chat filter and the normaliser is the product: "ك ل ب",
// "كـــلب", "k l b" and "klb" are one word, and a matcher that treats them as four is a filter
// that catches the polite and misses the determined. Everything here is pure and synchronous,
// because the guard runs inside the socket's send path and a network call there would make the
// sender wait for a dependency that can be down.

// Harakat, Quranic marks and the small high signs. Lucene's ArabicNormalizer removes exactly this
// family; the range list is copied rather than invented so a new mark does not silently survive.
const HARAKAT = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const TATWEEL = /\u0640/g;
// Zero-width characters, including the BOM. They are invisible to a reader and are the cheapest
// way to break a substring match.
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const ARABIC_INDIC = /[\u0660-\u0669\u06F0-\u06F9]/g;

const ARABIC_INDIC_ZERO = 0x0660;
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0;

// Letter variants that are the same letter to a reader: hamza forms, alef maksura, ta marbuta,
// and the hamza carriers. Lucene's set, plus the carriers it folds by rule.
const LETTER_FOLD: Array<[RegExp, string]> = [
  [/[\u0622\u0623\u0625\u0627\u0671]/g, "\u0627"], // آ أ إ ا ٱ -> ا
  [/\u0649/g, "\u064A"], // ى -> ي
  [/\u0629/g, "\u0647"], // ة -> ه
  [/\u0624/g, "\u0648"], // ؤ -> و
  [/\u0626/g, "\u064A"], // ئ -> ي
];

// Franco digits are letters in their own script, and francoKey keeps them as they are typed (see
// below): mapping 3 to ع here would collide with English words, and mapping it to "e" would read
// "3ars" as "ears". The Franco list carries the spellings people use, and the key space is the one
// they were written in.
// Leetspeak, for the English side. Kept apart from the Franco map because 5 is kha in one and s in
// the other: one skeleton per language, not one map with a conflict in it.
const LEET_TO_LATIN: Record<string, string> = {
  "0": "o",
  "1": "i",
  "2": "z",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
  "9": "g",
};

// The digits spelled out, in both languages, for the contact layer. A phone number written
// "zero one zero two three" is a phone number, and no parser finds it.
const SPELLED_DIGITS: Record<string, string> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  "\u0635\u0641\u0631": "0", // صفر
  "\u0648\u0627\u062D\u062F": "1", // واحد
  "\u0627\u062A\u0646\u064A\u0646": "2", // اتنين
  "\u0627\u062B\u0646\u064A\u0646": "2", // اثنين
  "\u062A\u0644\u0627\u062A\u0647": "3", // تلاته
  "\u062B\u0644\u0627\u062B\u0629": "3", // ثلاثة
  "\u0627\u0631\u0628\u0639\u0647": "4", // اربعه
  "\u0623\u0631\u0628\u0639\u0629": "4", // أربعة
  "\u062E\u0645\u0633\u0647": "5", // خمسه
  "\u062E\u0645\u0633\u0629": "5", // خمسة
  "\u0633\u062A\u0647": "6", // سته
  "\u0633\u062A\u0629": "6", // ستة
  "\u0633\u0628\u0639\u0647": "7", // سبعه
  "\u0633\u0628\u0639\u0629": "7", // سبعة
  "\u062A\u0645\u0627\u0646\u064A\u0647": "8", // تمانيه
  "\u062B\u0645\u0627\u0646\u064A\u0629": "8", // ثمانية
  "\u062A\u0633\u0639\u0647": "9", // تسعه
  "\u062A\u0633\u0639\u0629": "9", // تسعة
};

const digitOf = (code: number): string => {
  if (code >= ARABIC_INDIC_ZERO && code <= ARABIC_INDIC_ZERO + 9) return String(code - ARABIC_INDIC_ZERO);
  if (code >= EXTENDED_ARABIC_INDIC_ZERO && code <= EXTENDED_ARABIC_INDIC_ZERO + 9) {
    return String(code - EXTENDED_ARABIC_INDIC_ZERO);
  }
  return "";
};

/** NFKC, lowercase, no invisible marks, Arabic-Indic digits as ASCII, letter variants folded. */
export const baseForm = (input: string): string => {
  let out = input.normalize("NFKC").toLowerCase();
  out = out.replace(ZERO_WIDTH, "").replace(TATWEEL, "").replace(HARAKAT, "");
  out = out.replace(ARABIC_INDIC, (digit) => digitOf(digit.codePointAt(0) ?? 0) || digit);
  for (const [pattern, replacement] of LETTER_FOLD) out = out.replace(pattern, replacement);
  return out;
};

/** Runs of three or more of one letter collapse; a double is a word ("الله", "assess" is not). */
const collapseRuns = (input: string): string => input.replace(/(.)\1{2,}/gu, "$1");

const skeleton = (input: string, map: Record<string, string>, keepDigits = false): string => {
  let out = "";
  for (const char of collapseRuns(input)) {
    if (map[char]) out += map[char];
    else if (/\p{L}/u.test(char)) out += char;
    else if (keepDigits && /[0-9]/.test(char)) out += char;
  }
  return out;
};

/**
 * The Arabic skeleton: Arabic letters only, marks and variants folded, repeats collapsed.
 *
 * There is no transliteration between the scripts here, and that is deliberate. Arabic-to-Latin is
 * many-to-many (ق is 2 or g or q, ج is g, ث is s), and a table that guessed would turn one word into
 * several and several into one. Franco is therefore its own key space below, and each list carries
 * the spelling people actually type.
 */
export const arabicKey = (word: string): string => skeleton(baseForm(word), {});

/**
 * The Franco skeleton: Latin letters as typed, digits kept as digits, repeats collapsed, everything
 * else dropped. Digits are kept because 3 and 5 and 7 are letters in this script, and mapping them
 * to Latin ones would collide with English words ("3ars" would read as "ears").
 */
export const francoKey = (word: string): string => skeleton(baseForm(word), {}, true);

/** The English skeleton: leetspeak digits read as the letters they stand for. */
export const latinKey = (word: string): string => skeleton(baseForm(word), LEET_TO_LATIN);

// What the contact layer reads. Digits are kept, because folding them to letters would destroy the
// number it is looking for; obfuscation is removed instead.
// The keys are folded before they are used. The text being searched has already been through
// baseForm, which folds ta marbuta to ha and the alef forms to bare alef, so a key written with ة or
// أ would never match the text it was written for - the table above can keep the spellings a reader
// recognises, and matching happens in the one space.
const SPELLED_FOLDED: Record<string, string> = {};
for (const [word, digit] of Object.entries(SPELLED_DIGITS)) SPELLED_FOLDED[baseForm(word)] = digit;

// Lookarounds rather than \b: word boundaries are ASCII in JavaScript, so \b never matches beside
// an Arabic letter and the spelled-out digits silently did nothing.
const SPELLED_PATTERN = new RegExp(
  `(?<![\\p{L}])(${Object.keys(SPELLED_FOLDED)
    .sort((a, b) => b.length - a.length)
    .join("|")})(?![\\p{L}])`,
  "gu",
);

export const contactText = (input: string): string => {
  let out = baseForm(input);
  out = out.replace(SPELLED_PATTERN, (word) => SPELLED_FOLDED[word] ?? word);
  // Separators inside a number are the cheapest obfuscation there is: "010 1234 5678",
  // "010.1234.5678", "010-1234-5678". Squeezing them lets one digit-run rule see all three.
  out = out.replace(/(?<=\d)[\s.\-_/\\()]+(?=\d)/gu, "");
  // The same for the words "dot" and "at" in an address. Both are bounded on their own, so an
  // ordinary word that contains them ("cat", "dotty") is not rewritten into an address.
  // "dot" and "نقطة", "at" and "et": the second spelling of each is what people here actually type,
  // and a filter that only knows the English words is a filter an address walks past.
  out = out.replace(/\s*\b(?:\[?dot\]?)\b\s*/gu, ".");
  // Written in the folded form on purpose: baseForm has already turned ta marbuta into ha, so a
  // pattern spelled نقطة would never match the text it was written for.
  out = out.replace(/\s*نقطه\s*/gu, ".");
  out = out.replace(/\s*\b(?:\[?at\]?)\b\s*/gu, "@");
  out = out.replace(/\s*\bet\b\s*/gu, "@");
  return out;
};
