/**
 * The hosts a slider image may live on.
 *
 * One list, because two places have to agree about it and neither can see the other. The admin
 * service decides whether a URL may be saved, and the storefront's `next/image` refuses to
 * render any host that is not in `apps/user-ui/next.config.js` `images.remotePatterns`. A host
 * added to one and not the other fails silently in the direction that matters: the form accepts
 * what the renderer refuses, the row saves, and the home page is the thing that breaks.
 *
 * A case compares this list against that config rather than trusting the next person to
 * remember - see `tests/unit/slider-image-hosts-agree-with-config.spec.ts`. Adding a host here
 * without adding it there fails the suite, and the other way round too.
 */
export const SLIDER_IMAGE_HOSTS: readonly string[] = [
  "ik.imagekit.io",
  "images.unsplash.com",
  "images.pexels.com",
];

/**
 * Whether the storefront can render this URL at all.
 *
 * Two things, in the order they fail: the URL has to parse as https, and its host has to be one
 * of the above. http is refused rather than upgraded - every pattern in the storefront's config
 * is https-only, so an http row would be accepted here and refused there, which is the drift
 * this function exists to prevent.
 */
export const isRenderableSliderImageUrl = (value: unknown): boolean => {
  if (typeof value !== "string" || !value.trim()) return false;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  return SLIDER_IMAGE_HOSTS.includes(url.hostname);
};

/**
 * The two rules an image URL has to pass before it can be saved, as a message or null.
 *
 * They fail differently and the messages say which one failed, because the person fixing it
 * does something different for each: a value that is not an http(s) URL is a paste mistake,
 * and a host the storefront cannot render is a URL from somewhere this marketplace does not
 * serve images from.
 */
export const sliderImageUrlError = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return "Image URL is required";
  if (!/^https?:\/\//i.test(value.trim())) return "Image URL must be an http(s) URL";
  if (!isRenderableSliderImageUrl(value))
    return "Image URL must be on a host the storefront can display";
  return null;
};
