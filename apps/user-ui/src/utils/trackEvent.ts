import axios from "axios";

export type TrackEventPayload = {
  productId?: string;
  shopId?: string;
  action: string;
  device?: string;
  country?: string;
  city?: string;
  userId?: string; // ignored by the server, which uses the logged-in user
};

// Sends a storefront analytics event to the product service. Fire and forget:
// analytics never shows an error or redirects.
export const trackEvent = (payload: TrackEventPayload): Promise<unknown> =>
  axios
    .post(`${process.env.NEXT_PUBLIC_SERVER_URL}/product/api/track-event`, payload, {
      withCredentials: true,
    })
    .catch(() => undefined);
