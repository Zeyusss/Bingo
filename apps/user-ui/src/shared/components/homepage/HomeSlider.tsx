"use client";

import React, { useState, useEffect } from "react";
import Slider from "react-slick";
import Image from "next/image";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";

import "slick-carousel/slick/slick.css";
import "slick-carousel/slick/slick-theme.css";

const PrevArrow = ({ onClick }: any) => (
  <div
    className="absolute left-2 top-1/2 transform -translate-y-1/2 z-30 cursor-pointer bg-white rounded-full p-2 shadow-md"
    onClick={onClick}
  >
    <ArrowLeft />
  </div>
);

const NextArrow = ({ onClick }: any) => (
  <div
    className="absolute right-2 top-1/2 transform -translate-y-1/2 z-30 cursor-pointer bg-white rounded-full p-2 shadow-md"
    onClick={onClick}
  >
    <ArrowRight />
  </div>
);

/**
 * One slide's failure, contained.
 *
 * `next/image` throws at render when the row's host is not in this app's
 * `images.remotePatterns`, and the slider list is fetched inside this component, so an
 * uncaught throw takes the nearest boundary - the page - rather than the slide. The admin
 * form accepts any URL it is given, so a row pointing at a host the storefront cannot render
 * is already possible and rows like it may already be saved; this keeps one of them to one
 * missing slide.
 */
class SlideBoundary extends React.Component<
  { onFail: () => void; children: React.ReactNode },
  { failed: boolean }
> {
  constructor(props: { onFail: () => void; children: React.ReactNode }) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.onFail();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

const FALLBACK_AVATAR_URL = "/assets/HomeSlider/profile.webp";

const SLIDE_BACKGROUNDS = [
  "/assets/HomeSlider/wd-furniture-slider-1-opt-1.webp",
  "/assets/HomeSlider/wd-furniture-slider-2-opt-1.webp",
  "/assets/HomeSlider/wd-furniture-slider-3-opt-1.webp",
];

interface AdminSlider {
  id: string;
  title: string;
  description?: string;
  imageUrl: string;
  linkUrl?: string;
  position: number;
  textColor?: string;
  textPosition?: 'left' | 'center' | 'right';
  overlayOpacity?: number;
  buttonText?: string;
  buttonColor?: string;
  buttonUrl?: string;
  autoplaySpeed?: number;
}

const CustomSlider = ({ products }: { products: any[] }) => {
  const [adminSliders, setAdminSliders] = useState<AdminSlider[]>([]);
  // Slides whose image this app cannot render. Kept by id so the rest of the slider keeps
  // working, and so the fallback below knows whether anything is left.
  const [failedSlideIds, setFailedSlideIds] = useState<string[]>([]);
  const markSlideFailed = (id: string) =>
    setFailedSlideIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchSliders = async () => {
      try {
        const response = await fetch(`${process.env.NEXT_PUBLIC_SERVER_URL}/admin/api/sliders/active`);
        const data = await response.json();
        if (data.success && data.data.length > 0) {
          setAdminSliders(data.data);
        }
      } catch {
        // Silently fail and use fallback products
      } finally {
        setLoading(false);
      }
    };

    fetchSliders();
  }, []);

  const renderableSliders = adminSliders.filter((slide) => !failedSlideIds.includes(slide.id));
  // Nothing renderable falls back to the products the slider already falls back to when no
  // admin slider exists: a broken row should cost the slider, not the page, and the products
  // are what this component shows when it has no rows at all.
  const slidesToShow = renderableSliders.length > 0 ? renderableSliders : (loading ? [] : products);
  const isSingleSlide = slidesToShow.length === 1;

  if (loading) {
    return (
      <div className="relative w-full min-h-[500px] bg-gray-100 rounded-xl animate-pulse">
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="text-gray-400">Loading slides...</div>
        </div>
      </div>
    );
  }
  
  const autoplaySpeed = adminSliders.length > 0 && adminSliders[0].autoplaySpeed 
    ? adminSliders[0].autoplaySpeed 
    : 6000;

  const settings = {
    dots: !isSingleSlide, 
    infinite: !isSingleSlide, 
    autoplay: !isSingleSlide, 
    autoplaySpeed: autoplaySpeed,
    speed: 800,
    slidesToShow: 1,
    slidesToScroll: 1,
    nextArrow: isSingleSlide ? <></> : <NextArrow />, 
    prevArrow: isSingleSlide ? <></> : <PrevArrow />,
    beforeChange: () => {}, 
  };

  return (
    <div className="relative w-full">
      <Slider {...settings}>
        {slidesToShow.map((item, index) => {
          const isAdminSlider = 'position' in item;
          
          if (isAdminSlider) {
            const slider = item as AdminSlider;
            const textColor = slider.textColor || "#ffffff";
            const textPosition = slider.textPosition || "left";
            const overlayOpacity = slider.overlayOpacity || 0.3;
            const buttonText = slider.buttonText || "Learn More";
            const buttonColor = slider.buttonColor || "#000000";
            const buttonUrl = slider.buttonUrl || slider.linkUrl;
            
            return (
              <SlideBoundary key={slider.id} onFail={() => markSlideFailed(slider.id)}>
              <div className="relative min-h-[500px] overflow-hidden rounded-xl animate-wave-fade">
                <Image
                  src={slider.imageUrl}
                  alt={slider.title}
                  fill
                  priority
                  // A host that passes the render check can still fail to load. Both paths end
                  // in the same place: this slide is dropped and the others carry on.
                  onError={() => markSlideFailed(slider.id)}
                  className="object-cover w-full h-full z-0 transition-all duration-700"
                />

                {/* Overlay */}
                <div 
                  className="absolute inset-0 z-10"
                  style={{ 
                    backgroundColor: `rgba(0, 0, 0, ${overlayOpacity})` 
                  }}
                />

                <div 
                  className={`relative z-20 max-w-xl px-20 py-20 animate-slide-in-left ${
                    textPosition === 'center' ? 'mx-auto text-center' :
                    textPosition === 'right' ? 'ml-auto text-right' :
                    'text-left'
                  }`}
                >
                  <h2 
                    className="text-4xl font-bold mt-4 drop-shadow"
                    style={{ color: textColor }}
                  >
                    {slider.title}
                  </h2>

                  {slider.description && (
                    <p 
                      className="text-base mt-3 drop-shadow max-w-md"
                      style={{ color: textColor }}
                    >
                      {slider.description}
                    </p>
                  )}

                  <div className="mt-6">
                    {buttonUrl && buttonText && (
                      <Link
                        href={buttonUrl}
                        className="py-2 px-6 rounded-full text-sm font-semibold hover:opacity-90 transition inline-block"
                        style={{ 
                          backgroundColor: buttonColor,
                          color: '#ffffff'
                        }}
                      >
                        {buttonText}
                      </Link>
                    )}
                  </div>
                </div>
              </div>
              </SlideBoundary>
            );
          } else {
            const product = item;
            const bgImage = SLIDE_BACKGROUNDS[index % SLIDE_BACKGROUNDS.length];
            
            const shopAvatar = product?.Shop?.avatar?.url || FALLBACK_AVATAR_URL;
            const ownerName = product?.Shop?.name || "Unknown Shop";
            const productName = product?.title || "Unnamed Product";
            const rawDescription = product?.short_description || product?.description || "Discover this amazing handmade product crafted with care and attention to detail.";
            const productDescription = rawDescription.length > 120 ? rawDescription.substring(0, 120) + "..." : rawDescription;
            const category = product?.category || "category";
            const price = product?.sale_price ? `${product.sale_price} EGP` : "N/A";
            const productSlug = product?.slug || product?._id;

            return (
            <div
              key={product._id || index}
              className="relative min-h-[500px] overflow-hidden rounded-xl animate-wave-fade"
            >
              <Image
                src={bgImage}
                alt="Slide background"
                fill
                priority
                className="object-cover w-full h-full z-0 transition-all duration-700"
              />


              <div className="relative z-20 max-w-xl px-20 py-20 animate-slide-in-left">
                <p className="text-gray-800 text-sm drop-shadow">
                  Discover more products in the{" "}
                  <Link
                    href={`/products?categories=${encodeURIComponent(category)}&page=1`}
                    className="text-orange-600 underline font-semibold hover:text-orange-800 transition"
                  >
                    {category}
                  </Link>{" "}
                  category
                </p>

                <h2 className="text-4xl font-bold text-gray-900 mt-4 drop-shadow">
                  {productName}
                </h2>

                <div className="flex items-center gap-3 mt-4">
                  <p className="text-lg font-medium text-gray-800">by</p>
                  <Image
                    src={shopAvatar}
                    alt={`${ownerName} shop avatar`}
                    width={50}
                    height={50}
                    className="rounded-full object-cover"
                  />
                  <p className="text-lg font-medium text-gray-800">
                    {ownerName}
                  </p>
                </div>

                <p className="text-gray-700 text-base mt-3 drop-shadow max-w-md">
                  {productDescription}
                </p>

                <div className="mt-6">
                  <div className="mb-3">
                    <span className="text-2xl font-bold text-green-700">
                      {price}
                    </span>
                  </div>
                  <Link
                    href={`/product/${productSlug}`}
                    className="bg-black text-white py-2 px-6 rounded-full text-sm font-semibold hover:bg-gray-800 transition inline-block"
                  >
                    Shop Now
                  </Link>
                </div>
              </div>
            </div>
            );
          }
        })}
      </Slider>
    </div>
  );
};

export default CustomSlider;
