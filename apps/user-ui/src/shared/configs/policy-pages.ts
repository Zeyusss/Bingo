// The policy pages, named once.
//
// The index renders its cards from this list and the heading case reads it, so a page added here
// without a title, or a directory added without a line here, is a finding rather than a page the
// index does not link to. The titles are the cards' words and the pages' h1s: one string, so the
// two cannot drift the way they had ("Intellectual policies" under a card reading "Intellectual
// Property Policy", "Cases policies" under "Cases Policy").
export type PolicyPage = { slug: string; title: string };

export const POLICY_PAGES: PolicyPage[] = [
  { slug: "prohibites", title: "Prohibited Items Policy" },
  { slug: "intellectual", title: "Intellectual Property Policy" },
  { slug: "off-platform", title: "Off-Platform" },
  { slug: "content-policy", title: "Content Moderation" },
  { slug: "handmade", title: "Handmade Policy" },
  { slug: "commuinty", title: "Community Policy" },
  { slug: "buyer-policy", title: "Buyer Policy" },
  { slug: "cases", title: "Cases Policy" },
  { slug: "discrimination", title: "Discrimination and Hateful Content Policy" },
  { slug: "seller-policy", title: "Seller Policy" },
];
