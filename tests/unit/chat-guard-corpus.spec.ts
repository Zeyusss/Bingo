// The corpus is the filter's own test: every rule has a must-block case in each language it claims,
// and every false positive someone would actually meet has a must-allow case beside it. A rule that
// breaks an allow-case fails here rather than in a seller's inbox.
//
// The Egyptian cases are the point of the normaliser. Tatweel, spaced-out letters, Franco digits and
// leetspeak are all ways of writing one word, and a filter that reads them as four catches the
// polite and misses the determined.
import { screenMessage } from "@packages/chat-guard";
import { arabicKey, francoKey, latinKey, contactText } from "@packages/chat-guard/normalise";

const block = (text: string, ruleId?: string, allowedHosts?: string[]) => {
  const verdict = screenMessage(text, { allowedHosts });
  expect(verdict.allowed).toBe(false);
  if (!verdict.allowed && ruleId) expect(verdict.ruleId).toBe(ruleId);
  return verdict;
};

const allow = (text: string, allowedHosts?: string[]) => {
  const verdict = screenMessage(text, { allowedHosts });
  if (!verdict.allowed) {
    throw new Error(`expected "${text}" to be allowed, refused for ${verdict.ruleId} on "${verdict.matchedSpan}"`);
  }
  return verdict;
};

describe("the normaliser reads one word however it is written", () => {
  it("folds tatweel, harakat and repeated letters to one skeleton", () => {
    expect(arabicKey("شـــرموط")).toBe(arabicKey("شرموط"));
    expect(arabicKey("شَرْمُوط")).toBe(arabicKey("شرموط"));
    expect(arabicKey("شرمووووط")).toBe(arabicKey("شرموط"));
  });

  it("keeps Franco digits as letters of their own script", () => {
    // Franco is not transliterated into Arabic: 3 is ع to a reader and "3" to a matcher, so the two
    // scripts meet in the word list, which carries both spellings of the same word.
    expect(francoKey("3aars")).toBe("3aars");
    expect(francoKey("shar-moot")).toBe("sharmoot");
    expect(arabicKey("عرص")).toBe(arabicKey("عــرص"));
  });

  it("reads leetspeak as letters on the English side", () => {
    expect(latinKey("sh1t")).toBe(latinKey("shit"));
    expect(latinKey("fuuuck")).toBe(latinKey("fuck"));
  });

  it("squeezes the obfuscation out of a phone number", () => {
    expect(contactText("010 1234 5678")).toContain("01012345678");
    expect(contactText("صفر واحد صفر واحد")).toContain("0101");
    expect(contactText("name at gmail dot com")).toContain("name@gmail.com");
  });
});

describe("contact details and links are refused", () => {
  it("refuses an Egyptian mobile written plainly", () => {
    block("كلمني على 01012345678", "contact:phone");
  });

  it("refuses the same number with separators", () => {
    block("010-1234-5678", "contact:phone");
  });

  it("refuses the number spelled out in Arabic", () => {
    block("صفر واحد صفر واحد اثنين ثلاثة اربعه خمسه ستة سبعة ثمانية", "contact:phone");
  });

  it("refuses an email address written plainly", () => {
    block("mail me: seller@example.com", "contact:email");
  });

  it("refuses an email written with at and dot", () => {
    block("seller at gmail dot com", "contact:email");
  });

  it("refuses a link to another site", () => {
    block("check https://example.com/item/1", "contact:link");
  });

  it("refuses a bare domain and a wa.me link", () => {
    block("wa.me/201012345678", "contact:link");
    block("shop.example.com has it cheaper", "contact:link");
  });

  it("allows the platform's own link", () => {
    allow("شوف المنتج هنا https://bingo.eg/p/123", ["bingo.eg"]);
  });
});

describe("technical payload shapes are refused", () => {
  it("refuses a script tag", () => { block('<script>alert(1)</script>', "payload:script-tag"); });
  it("refuses an event handler", () => { block('<img src=x onerror="alert(1)">', "payload:event-handler"); });
  it("refuses a javascript scheme", () => { block("javascript:alert(1)", "payload:js-scheme"); });
  it("refuses a template injection marker", () => { block("${process.env.SECRET}", "payload:template-injection"); });
});

describe("abuse is refused after normalising", () => {
  it("refuses an Arabic insult with tatweel", () => { block("انت شـــرموط", "abuse:word"); });
  it("refuses an Arabic insult with the letters spaced out", () => { block("ش ر م و ط", "abuse:word"); });
  it("refuses the same insult written in Franco", () => { block("ya sharmot", "abuse:word"); });
  it("refuses an English insult with repeated letters", () => { block("you fuuucking idiot", "abuse:word"); });
  it("refuses an English insult in leetspeak", () => { block("what a sh1t seller", "abuse:word"); });
});

describe("ordinary chat is allowed", () => {
  it("allows the English words that share a skeleton with an insult", () => {
    allow("that is a classic mistake, I will assess it and pass it to the assistant");
    allow("the compass is in the document");
    allow("cucumber and shiitake");
  });

  it("allows ordinary Egyptian Arabic", () => {
    allow("المنتج ده كويس وباكس");
    allow("هبعتلك الطلب بكره الصبح");
    allow("بكام الكسبرة والزبادي؟");
  });

  it("allows the words a buyer uses without meaning harm", () => {
    // These were in the first bundle and were removed after reading it against ordinary chat: the
    // list keeps a word if a person would report it, and drops one a person would use plainly.
    allow("هروح أرمي الكرتونة في الزبالة");
    allow("الزبالة جت النهاردة");
    allow("هدومي وسخة من الشغل");
    allow("المبلغ حقير بس مش مشكلة");
    allow("اللبوة في حديقة الحيوان");
  });

  it("refuses the four ordinary words when they are addressed at a person", () => {
    // The difference between a report and an ordinary sentence is the addressing word, so that is
    // what the rule matches: bare "لبوة" is a lioness, "انت لبوة" is an insult.
    block("انت لبوة", "abuse:word");
    block("انتي حقيرة", "abuse:word");
    block("يا وسخ", "abuse:word");
    block("انتم زبالة", "abuse:word");
    // The plural is how a group is addressed here, and the first version of this rule matched the
    // singular spellings only - so the plural walked through while every singular form was refused.
    block("انتم حقيرين", "abuse:word");
    block("انتم وسخين", "abuse:word");
    block("انتم زبالين", "abuse:word");
    block("يا حقيرين", "abuse:word");
    block("يا وسخين", "abuse:word");
  });

  it("allows an order code, a coupon and a question about a link", () => {
    // The commerce words: a refused order code or coupon is a refused sale, and asking for a link
    // is not sending one.
    allow("الاوردر ORD-1080 وصل");
    allow("الكوبون 12345678 شغال؟");
    allow("كود الخصم ايه؟");
    allow("ابعت اللينك بتاع المنتج");
    allow("المقاس 42 متاح؟");
  });

  it("refuses the same phone number written with Arabic-Indic digits or a country code", () => {
    block("٠١٠١٢٣٤٥٦٧٨", "contact:phone");
    block("+201012345678", "contact:phone");
    block("٠١٠ ١٢٣٤ ٥٦٧٨", "contact:phone");
  });

  it("refuses an address written with the spellings used here", () => {
    block("ahmed et gmail dot com", "contact:email");
    // The dot spelled as a word leaves a host, not a full address, so the link rule answers first:
    // what matters is that it is refused on the contact layer rather than allowed through.
    const spelled = screenMessage("ahmed نقطة com");
    expect(spelled.allowed).toBe(false);
    if (!spelled.allowed) expect(spelled.layer).toBe("contact");
  });

  it("refuses a ten-digit run, which is the cost of catching a mobile typed without its zero", () => {
    // Pinned as a decision, not left as an accident: a ten-digit coupon is refused as a phone. The
    // threshold is ten because a mobile typed without its leading zero is ten, and that evasion is
    // worth more than a coupon that comes back in the composer with a reason.
    block("1234567890", "contact:phone");
    allow("الكوبون 12345678 شغال؟");
  });

  it("allows a short number that is not a phone", () => {
    allow("الاوردر رقم 12345 لسه مجاش");
    allow("عندي 3 قطع");
  });

  it("allows a developer talking about code without a payload shape", () => {
    allow("the handler returns 500 when the token is missing");
  });
});

describe("the guard fails open and says so", () => {
  it("allows and marks degraded rather than blocking every message", () => {
    const verdict = screenMessage(null as unknown as string);
    expect(verdict.allowed).toBe(true);
  });
});

describe("the link layer with no host configured", () => {
  it("refuses every link rather than opening the door", () => {
    // A deploy that forgot the variable must block links, not allow them: the failure is then a
    // refused message and a loud line in the log, never a sale that left the platform.
    const verdict = screenMessage("look at https://example.com/item", { env: {} });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.ruleId).toBe("contact:link");
  });

  it("still allows a configured host, so the refusal is about configuration and not about links", () => {
    const verdict = screenMessage("look at https://bingo.eg/p/1", { env: { FRONTEND_URL: "https://bingo.eg" } });
    expect(verdict.allowed).toBe(true);
  });
});
