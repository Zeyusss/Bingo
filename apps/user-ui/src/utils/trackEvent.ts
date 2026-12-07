import axios from "axios";
import { csrfHeadersFor } from "@packages/libs/auth/csrf-client";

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
      // The route is a guarded write, so it is refused without this. The event is
      // still fire and forget: a refusal is dropped with the rest.
      headers: csrfHeadersFor("user", "post"),
    })
    .catch(() => undefined);
