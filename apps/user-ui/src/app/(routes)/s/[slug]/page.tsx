import { Metadata } from "next";
import ShopPage, {
  generateMetadata as shopMetadata,
} from "../../shop/[id]/page";

// Public storefront at /s/<slug>. It renders the same shop page as /shop/<id>;
// the seller service accepts either an id or a slug.

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return shopMetadata({ params: Promise.resolve({ id: slug }) });
}

const StorefrontPage = async (props: { params: Promise<{ slug: string }> }) => {
  const { slug } = await props.params;
  return ShopPage({ params: Promise.resolve({ id: slug }) });
};

export default StorefrontPage;
