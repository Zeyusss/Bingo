import ProductDetails from "../../../../shared/modules/product/product-details.page";
import axiosInstance from "../../../../utils/axiosInstance";
import { Metadata } from "next";
import Link from "next/link";
import React from "react";

// A product that was removed, unpublished, or belongs to a hidden shop comes
// back as a 404 from the product service. That is not a broken page: the link is
// simply out of date, and the buyer can act on it. Anything else is a real
// failure and still goes to the error boundary, which offers a retry.
type ProductResult =
  | { kind: "found"; product: any }
  | { kind: "gone" };

async function fetchProductDetails(slug: string): Promise<ProductResult> {
  try {
    // A slug is user input: encode it so a slash or a space cannot reshape the
    // request path.
    const response = await axiosInstance.get(
      `/product/api/get-product/${encodeURIComponent(slug)}`,
    );
    return { kind: "found", product: response.data.product };
  } catch (error: any) {
    if (error?.response?.status === 404) return { kind: "gone" };
    throw error;
  }
}

export async function generateMetadata(props: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const params = await props.params;
  const result = await fetchProductDetails(params.slug);
  if (result.kind === "gone") {
    return {
      title: "This product is no longer available | Bingo Marketplace",
      description: "This product has been removed or is not published any more.",
      robots: { index: false, follow: true },
    };
  }
  const product = result.product;
  return {
    title: `${product?.title} | Bingo Marketplace`,
    description:
      product?.short_description ||
      "Discover high-quality products on Bingo Marketplace.",
    openGraph: {
      title: product?.title,
      description: product?.short_description || "",
      images: [product?.images?.[0]?.url || "default-image.jpg"],
      type: "website",
      url: `https://yourdomain.com/product/${product?.slug}`,
    },
    twitter: {
      card: "summary_large_image",
      title: product?.title,
      description: product?.short_description || "",
      images: [product?.images?.[0]?.url || "/default-image.jpg"],
    },
  };
}

const Page = async (props: { params: Promise<{ slug: string }> }) => {
  const params = await props.params;
  const result = await fetchProductDetails(params.slug);

  if (result.kind === "gone") {
    return (
      <div className="mx-auto max-w-md px-4 py-24 text-center">
        <h1 className="text-2xl font-semibold text-gray-900">This product is no longer available</h1>
        <p className="mt-3 text-sm text-gray-600">
          The seller has removed it, or it is not published any more. Viewing this page did not charge
          you.
        </p>
        <Link
          href="/products"
          className="mt-6 inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          Browse other products
        </Link>
      </div>
    );
  }

  return (
    <div>
      <ProductDetails productDetails={result.product} />
    </div>
  );
};

export default Page;
