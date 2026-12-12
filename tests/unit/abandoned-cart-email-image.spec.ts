// The item image in the abandoned-cart email.
//
// The template rendered `<img src="<%= item.image || 'https://via.placeholder.com/80' %>">`,
// and the sender sets `image` to `product.images[0].url || null` (order-lifecycle.job.ts:806)
// - so any item whose product has no image, or whose product row is gone, put a
// via.placeholder.com URL in a buyer's inbox. That service has been unreliable for years: the
// buyer gets a broken-image box in the one email whose job is to bring them back, and a third
// party learns who opened it and when.
//
// The fix is not a better placeholder. The row already carries the name, the quantity and the
// price, which is what the email is for, so the image is rendered only when the item has one.
import * as fs from "fs";
import * as path from "path";
import ejs from "ejs";

const templateDir = path.join(__dirname, "../../packages/mail/templates");
const templatePath = path.join(templateDir, "abandoned-cart.ejs");

const render = (cartItems: any[]) =>
  ejs.render(fs.readFileSync(templatePath, "utf8"), {
    userName: "Zeyad",
    cartItems,
    totalAmount: 1200,
    cartUrl: "https://bingo.example/cart",
    unsubscribeUrl: "https://bingo.example/unsubscribe",
  });

const item = (over: Record<string, any> = {}) => ({
  name: "Handmade mug",
  quantity: 2,
  price: 600,
  image: "https://cdn.bingo.example/mug.jpg",
  ...over,
});

describe("the abandoned-cart email's item image", () => {
  it("renders the product's own image when it has one", () => {
    const html = render([item()]);
    expect(html).toContain('src="https://cdn.bingo.example/mug.jpg"');
    expect(html).toContain('alt="Handmade mug"');
  });

  it("renders no image at all when the item has none", () => {
    const html = render([item({ image: null })]);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("via.placeholder.com");
  });

  it("keeps the row's own facts when the image is missing", () => {
    const html = render([item({ image: null })]);
    expect(html).toContain("Handmade mug");
    expect(html).toContain("Quantity: 2");
    expect(html).toContain("1200.00 EGP");
  });

  it("keeps an empty string out of the src as well", () => {
    const html = render([item({ image: "" })]);
    expect(html).not.toContain("<img");
  });

  it("leaves no mail template pointing at a third-party placeholder host", () => {
    // Comments are stripped first: the note above the image names the host it replaced, and a
    // comment is not a URL in an email. What is scanned is what a template would render.
    const stripComments = (source: string) =>
      source.replace(/<%#[\s\S]*?%>/g, "").replace(/<!--[\s\S]*?-->/g, "");
    const templates = fs.readdirSync(templateDir).filter((name) => name.endsWith(".ejs"));
    expect(templates.length).toBeGreaterThan(10);
    const offenders = templates.filter((name) =>
      /via\.placeholder\.com|placehold\.it|placeholder\.com/.test(
        stripComments(fs.readFileSync(path.join(templateDir, name), "utf8"))
      )
    );
    expect(offenders).toEqual([]);
  });
});
