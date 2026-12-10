import fs from "node:fs";
import path from "node:path";
import {
  SLIDER_IMAGE_HOSTS,
  isRenderableSliderImageUrl,
  sliderImageUrlError,
} from "@packages/utils/slider-image-hosts";

// Two things are pinned here. The first is what the admin service now refuses before it stores
// a slider row, and the two rules fail differently: a value that is not an http(s) URL at all,
// and a host the storefront cannot render. The second is the drift that let a bad row exist in
// the first place - the service's list of hosts and the storefront's `images.remotePatterns`
// are two files that nobody compared, so a host could be in one and not the other and the only
// symptom would be a home page that dies on a row the form happily accepted.

describe("what the slider form refuses", () => {
  it("refuses a value that is not an http(s) URL at all", () => {
    expect(sliderImageUrlError("")).toBe("Image URL is required");
    expect(sliderImageUrlError("   ")).toBe("Image URL is required");
    expect(sliderImageUrlError(undefined)).toBe("Image URL is required");
    expect(sliderImageUrlError("javascript:alert(1)")).toBe("Image URL must be an http(s) URL");
    expect(sliderImageUrlError("/assets/HomeSlider/profile.webp")).toBe(
      "Image URL must be an http(s) URL",
    );
    expect(sliderImageUrlError("not a url")).toBe("Image URL must be an http(s) URL");
  });

  it("refuses a host the storefront cannot render, and says which rule failed", () => {
    expect(sliderImageUrlError("https://evil.example.com/banner.jpg")).toBe(
      "Image URL must be on a host the storefront can display",
    );
    // http on an allowed host is the case that reads as allowed and is not: every pattern in
    // the storefront's config is https-only.
    expect(sliderImageUrlError("http://ik.imagekit.io/shop/banner.jpg")).toBe(
      "Image URL must be on a host the storefront can display",
    );
  });

  it("accepts each host the storefront can render", () => {
    for (const host of SLIDER_IMAGE_HOSTS) {
      expect(sliderImageUrlError(`https://${host}/shop/banner.jpg`)).toBeNull();
      expect(isRenderableSliderImageUrl(`https://${host}/shop/banner.jpg`)).toBe(true);
    }
  });
});

describe("the service's list and the storefront's config", () => {
  // Read as text rather than required: next.config.js exports the result of composePlugins,
  // and that call needs a Next/Nx context a unit case does not have. The block is small and
  // its shape is fixed, so the hostnames are read off it directly - and a change to that shape
  // makes this case fail loudly rather than silently compare nothing.
  const configPath = path.join(process.cwd(), "apps/user-ui/next.config.js");
  const source = fs.readFileSync(configPath, "utf8");
  const images = /images:\s*\{[\s\S]*?remotePatterns:\s*\[([\s\S]*?)\n\s*\],/.exec(source);
  const block = images?.[1] ?? "";
  const hosts = Array.from(block.matchAll(/hostname:\s*"([^"]+)"/g)).map((m) => m[1]);
  const protocols = Array.from(block.matchAll(/protocol:\s*"([^"]+)"/g)).map((m) => m[1]);
  const pathnames = Array.from(block.matchAll(/pathname:\s*"([^"]+)"/g)).map((m) => m[1]);

  it("finds the remotePatterns block it is comparing", () => {
    expect(block.length).toBeGreaterThan(0);
    expect(hosts.length).toBeGreaterThan(0);
  });

  it("allows exactly the hosts the service accepts", () => {
    expect([...hosts].sort()).toEqual([...SLIDER_IMAGE_HOSTS].sort());
  });

  it("allows them over https only, for every path", () => {
    expect(protocols).toHaveLength(hosts.length);
    expect(pathnames).toHaveLength(hosts.length);
    expect(new Set(protocols)).toEqual(new Set(["https"]));
    expect(new Set(pathnames)).toEqual(new Set(["/**"]));
  });
});
