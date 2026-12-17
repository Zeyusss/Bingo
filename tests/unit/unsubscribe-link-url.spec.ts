// The unsubscribe link is the one thing in a reminder email the buyer is asked to
// act on, and it used to fall back to http://localhost:8080 when no public URL was
// configured: a link that cannot work, discovered by the buyer rather than by us.
// These pin the refusal, the boot assertion that turns it into a failure we see,
// and the fact that both services that send the mail carry that assertion.
import fs from "fs";
import path from "path";
import {
  assertPublicApiUrlConfigured,
  publicApiUrl,
  unsubscribeUrlFor,
} from "@packages/utils/unsubscribe-token";
import { setEnv, unsetEnv, setNodeEnv } from "../helpers/env";

const ENV_KEYS = ["PUBLIC_API_URL", "NEXT_PUBLIC_SERVER_URL", "EMAIL_UNSUBSCRIBE_SECRET", "NODE_ENV"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.EMAIL_UNSUBSCRIBE_SECRET = "test-secret";
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) unsetEnv(key);
    else setEnv(key, saved[key] as string);
  }
});

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
};

describe("where the unsubscribe link points", () => {
  it("uses PUBLIC_API_URL when it is set", () => {
    process.env.PUBLIC_API_URL = "https://api.example.com";
    expect(unsubscribeUrlFor("u1").startsWith(
      "https://api.example.com/product/api/abandoned-cart/unsubscribe-by-link?",
    )).toBe(true);
  });

  it("falls back to NEXT_PUBLIC_SERVER_URL, which the storefront already sets to the same host", () => {
    process.env.NEXT_PUBLIC_SERVER_URL = "https://shop.example.com";
    expect(publicApiUrl()).toBe("https://shop.example.com");
  });

  it("drops a trailing slash so the path is not doubled", () => {
    process.env.PUBLIC_API_URL = "https://api.example.com/";
    expect(publicApiUrl()).toBe("https://api.example.com");
  });

  it("refuses to build a link rather than pointing it at localhost", () => {
    const message = messageOf(() => unsubscribeUrlFor("u1"));
    expect(message).toMatch(/PUBLIC_API_URL/);
    expect(message).not.toMatch(/localhost/);
  });

  it("stops a production boot with no public URL", () => {
    setNodeEnv("production");
    expect(() => assertPublicApiUrlConfigured()).toThrow(/PUBLIC_API_URL/);
  });

  it("lets a local run start without one", () => {
    setNodeEnv("development");
    expect(() => assertPublicApiUrlConfigured()).not.toThrow();
  });
});

describe("both services that send the mail assert it at boot", () => {
  for (const app of ["product-service", "order-service"]) {
    it(`${app} calls the assertion at startup`, () => {
      const src = fs.readFileSync(path.join(__dirname, `../../apps/${app}/src/main.ts`), "utf8");
      expect(src).toMatch(/assertPublicApiUrlConfigured\(\);/);
    });
  }
});
