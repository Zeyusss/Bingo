import SellerProfile from "apps/user-ui/src/shared/modules/seller/seller-profile";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import { resolveSellerReadEndpoint } from "apps/user-ui/src/utils/seller-read-endpoint";
import {
  classifyShopLoadFailure,
  shopLoadMessage,
  ShopLoadFailure,
} from "apps/user-ui/src/utils/shop-load-failure";
import { Metadata } from "next";
import React, { cache } from "react";

// One shop page view used to fetch the shop twice: generateMetadata below and the
// page body both call this, and Next only dedupes a `fetch`, not an axios call,
// so the second call paid for the same four queries again (the shop row with its
// embedded reviews, the followers count, the products count and the events
// count). React's cache memoises per request, so the second call reads the first
// result and the shop is read once per render. Measured on Next 16.5.1 with
// React 19.3.1, same two call sites in one module: 2 requests without this
// wrapper, 1 with it.
// Two ways this read can fail, and only one of them is about the shop.
//
// The read below goes out from this Next server, not from the shopper's browser
// (see the caller note in apps/seller-service/src/middleware/publicReadLimiter.ts),
// which is why its address is resolved per deployment rather than per shopper:
// SELLER_SERVICE_INTERNAL_URL and INTERNAL_SERVICE_TOKEN, when both are set, send it
// straight to seller-service and off the public edge, where one address would
// otherwise make every shop page view in the site one client
// (utils/seller-read-endpoint.ts has the argument and the fallback). Neither is a
// NEXT_PUBLIC_ variable: they are read in this server component and never reach a
// browser. Any answer that is not the shop - a rate limit from the gateway or from
// seller-service, a 5xx, a dropped connection - used to land in the same "Shop Not
// Found" panel this page shows for a shop that does not exist, so a live shop read
// as deleted to the shopper and to anything indexing the page. The two are kept
// apart here: `missing` is the service saying the shop is not there (a 404, or a
// 200 with no shop in it), `unavailable` is everything else and is a failure to
// load a shop that is still there.
const fetchSellerDetails = cache(async (shopId: string) => {
  try {
    const endpoint = resolveSellerReadEndpoint(shopId);
    const response = await axiosInstance.get(endpoint.url, {
      headers: endpoint.headers,
    });

    if (response.data?.shop) {
      return {
        shop: response.data.shop,
        followersCount: response.data.followersCount || 0,
        productsCount: response.data.productsCount || 0,
        eventsCount: response.data.eventsCount || 0,
        failure: null as ShopLoadFailure,
        error: undefined as string | undefined,
      };
    }

    return {
      shop: null,
      followersCount: 0,
      productsCount: 0,
      eventsCount: 0,
      failure: "missing" as ShopLoadFailure,
      error: shopLoadMessage("missing", undefined) as string | undefined,
    };
  } catch (error) {
    console.error("Error fetching seller details:", error);
    // Which of the two failures this is belongs in a function that can be tested, not
    // in a ternary here: utils/shop-load-failure.ts has the rule and the reason (400
    // and 404 are about the shop, everything else is about the service).
    const status = (error as { response?: { status?: number } })?.response?.status;
    const failure = classifyShopLoadFailure(status);
    return {
      shop: null,
      followersCount: 0,
      productsCount: 0,
      eventsCount: 0,
      failure,
      // A fixed sentence, not the exception's own text. The message an HTTP client
      // throws carries the status, and on a dropped connection the host and port it
      // could not reach - which, with SELLER_SERVICE_INTERNAL_URL set, is
      // seller-service itself. The status and the raw message are in the
      // console.error above; this string is what a shopper reads.
      error: shopLoadMessage(failure, status) as string | undefined,
    };
  }
});

// dynamic metadata
export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const data = await fetchSellerDetails(id);

  // A shop that could not be loaded is not a shop that is gone, and a search engine
  // must not be told it is: this page answers 200 for a failure to load, so the
  // metadata is where it says "do not index this". The retry lives on the page.
  if (data.failure === "unavailable") {
    return {
      title: "Shop unavailable | Bingo Marketplace",
      description:
        "This shop could not be loaded just now. The shop is still there, so try again in a moment.",
      robots: { index: false, follow: false },
    };
  }

  // Same directive for the other soft 404: a bad id or slug is a page with no shop
  // behind it, and without this the title it gets indexed under is "undefined |
  // Bingo Marketplace".
  if (data.failure === "missing") {
    return {
      title: "Shop not found | Bingo Marketplace",
      description: "There is no shop at this address.",
      robots: { index: false, follow: false },
    };
  }

  return {
    title: `${data?.shop?.name} | Bingo Marketplace`,
    description:
      data?.shop?.bio ||
      "Explore products and services from trusted sellers on Bingo.",
    openGraph: {
      title: `${data.shop?.name} | Bingo Marketplace`,
      description:
        data?.shop?.bio ||
        "Explore products and services from trusted sellers on Bingo.",
      type: "website",
      images: [
        {
          url: data?.shop?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756",
          width: 800,
          height: 600,
          alt: data?.shop?.name || "Shop Logo",
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: `${data?.shop?.name} | Bingo Marketplace`,
      description:
        data?.shop?.bio ||
        "Explore products and services from trusted sellers on Bingo.",
      images: [data?.shop?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756"],
    },
  };
}

const Page = async (props: { params: Promise<{ id: string }> }) => {
  const params = await props.params;
  const data = await fetchSellerDetails(params.id);

  // The service did not answer for this shop. It is not gone, and the page says so:
  // a shopper who is told a live shop was deleted has no reason to come back, and a
  // rate limit or a bad minute at the provider is not that shop's fault. A plain
  // link, so the retry works with no JavaScript.
  if (data.failure === "unavailable") {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="text-center p-6 max-w-md mx-auto bg-white rounded-lg shadow-sm">
          <h2 className="text-2xl font-bold mb-2 text-gray-800">
            This shop could not be loaded
          </h2>
          <p className="text-gray-600 mb-4">
            The shop is still here. The page could not be fetched just now, so
            nothing has been removed. Try again in a moment.
          </p>
          {/* The one place this pairing is defined: red-700 on red-50 measures 5.91:1
              on the rendered panel at 14px (red-600 on the same tint was 4.41:1, under
              AA's 4.5). Named here rather than eyeballed per component, the same rule
              as --text-on-page in app/global.css. */}
          {data?.error && (
            <div className="mt-4 p-3 bg-red-50 text-red-700 rounded text-sm">
              {data.error}
            </div>
          )}
          <div className="mt-6 flex items-center justify-center gap-3">
            <a
              href={`/shop/${params.id}`}
              className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors"
            >
              Try again
            </a>
            <a
              href="/"
              className="px-4 py-2 border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 transition-colors"
            >
              Return to Home
            </a>
          </div>
        </div>
      </div>
    );
  }

  if (!data?.shop) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="text-center p-6 max-w-md mx-auto bg-white rounded-lg shadow-sm">
          <h2 className="text-2xl font-bold mb-2 text-gray-800">
            Shop Not Found
          </h2>
          <p className="text-gray-600 mb-4">
            No shop with this address exists.
          </p>
          <div className="mt-6">
            <a
              href="/"
              className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors"
            >
              Return to Home
            </a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      <SellerProfile
        shop={data.shop}
        followersCount={data.followersCount || 0}
        productsCount={data.productsCount || 0}
        eventsCount={data.eventsCount || 0}
      />
    </div>
  );
};

export default Page;
