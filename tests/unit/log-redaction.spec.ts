// What the log stream is allowed to carry: an unsubscribe token in a URL or a
// query, and a photo uploaded under "image".
import {
  deepRedactSensitive,
  redactUrl,
} from "../../packages/libs/logs/redact-sensitive";

describe("redactUrl", () => {
  it("blanks a token in the query string and keeps the path", () => {
    expect(
      redactUrl("/product/api/abandoned-cart/unsubscribe-by-link?userId=abc&token=deadbeef"),
    ).toBe("/product/api/abandoned-cart/unsubscribe-by-link?userId=abc&token=%5BREDACTED%5D");
  });

  it("leaves a URL with no query alone", () => {
    expect(redactUrl("/api/products")).toBe("/api/products");
  });

  it("handles nothing", () => {
    expect(redactUrl(undefined)).toBeUndefined();
  });
});

describe("deepRedactSensitive", () => {
  it("redacts a nested token, which the old shallow pass missed", () => {
    expect(deepRedactSensitive({ query: { token: "abc" } })).toEqual({
      query: { token: "[REDACTED]" },
    });
  });

  it("redacts an uploaded photo sent as image or file", () => {
    expect(deepRedactSensitive({ image: "data:image/png;base64,AAA" })).toEqual({
      image: "[REDACTED]",
    });
    expect(deepRedactSensitive({ file: "data:image/png;base64,AAA" })).toEqual({
      file: "[REDACTED]",
    });
    expect(deepRedactSensitive({ photo: "AAA" })).toEqual({ photo: "[REDACTED]" });
  });

  it("redacts any value large enough to be a payload, whatever its key", () => {
    const big = "A".repeat(9 * 1024);
    expect(deepRedactSensitive({ avatarFile: big })).toEqual({ avatarFile: "[REDACTED]" });
    expect(deepRedactSensitive({ uploads: [big] })).toEqual({ uploads: ["[REDACTED]"] });
  });

  it("keeps a long-ish identifier readable, so the size rule does not eat ids", () => {
    const longId = "f".repeat(200);
    expect(deepRedactSensitive({ fileId: longId })).toEqual({ fileId: longId });
  });

  it("keeps file ids and urls readable, which is what logs are read for", () => {
    const payload = { fileId: "file-123", file_url: "https://ik.example/a.webp" };
    expect(deepRedactSensitive(payload)).toEqual(payload);
  });
});
