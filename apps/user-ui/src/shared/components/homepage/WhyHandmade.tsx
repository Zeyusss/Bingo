"use client";

import Image from "next/image";

// The video that used to sit in this section was a stranger's monetised YouTube upload,
// embedded under the heading "Bingo HandMade collection" - a claim about Bingo's own making
// that the code could not back, on a storefront whose products come from sellers. The section
// keeps its copy, its list and its photograph; what went is the player and the claim.
const WhyHandmade = () => {
  return (
    <section className="py-16 px-4 md:px-20 lg:px-28 relative font-worksans">
      <div className="mx-auto">
        <h2 className="text-3xl md:text-4xl font-bold text-[#1c1c1c] mb-5">
          Why Buy Handmade?
        </h2>

        <div className="flex flex-col md:flex-row items-center gap-6">
          <div className="md:w-1/2 relative">
            <Image
              src="/assets/whychoosehandmade/whychooseus.webp"
              alt="Chair"
              width={500}
              height={500}
              className="w-full h-auto"
            />
          </div>

          <div className="md:w-1/2">
            <p className="text-gray-700 mb-3 font-bold">
              Bingo — Where soulful finds meet everyday needs.
            </p>

            <p className="text-gray-500 mb-3">
              Handmade, Heartmade is more than just a shop – it’s a celebration
              of soulful craftsmanship. Every product you’ll find here is
              lovingly handcrafted, designed to carry the warmth, story, and
              spirit of its maker. Whether you’re searching for a heartfelt gift
              or something special for yourself, you’ll discover pieces that
              feel personal, purposeful, and full of heart.
            </p>

            <ul className="pl-10 space-y-2 mb-5 list-disc marker:text-[#ff8a00]">
              <li className="text-[#777] leading-[26px]">
                Support independent artisans and small businesses
              </li>
              <li className="text-[#777] leading-[26px]">
                Unique, one-of-a-kind products crafted with care
              </li>
              <li className="text-[#777] leading-[26px]">
                Eco-friendly and sustainable choices
              </li>
              <li className="text-[#777] leading-[26px]">
                High quality, made with love
              </li>
            </ul>

          </div>
        </div>
      </div>

    </section>
  );
};

export default WhyHandmade;