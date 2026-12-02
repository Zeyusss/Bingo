import { normalizePhone, buildWhatsAppUrl } from "@packages/utils/whatsapp";

describe("whatsapp links", () => {
  it("normalises Egyptian numbers", () => {
    expect(normalizePhone("01012345678")).toBe("201012345678");
    expect(normalizePhone("+20 101 234 5678")).toBe("201012345678");
    expect(normalizePhone("0020101234567")).toBe("20101234567");
    expect(normalizePhone("1012345678")).toBe("201012345678");
  });

  it("rejects numbers that are too short", () => {
    expect(normalizePhone("12")).toBeNull();
  });

  it("builds a wa.me url with encoded text", () => {
    expect(buildWhatsAppUrl("01012345678", "a b")).toBe(
      "https://wa.me/201012345678?text=a%20b",
    );
    expect(buildWhatsAppUrl("xx", "hi")).toBeNull();
  });
});
