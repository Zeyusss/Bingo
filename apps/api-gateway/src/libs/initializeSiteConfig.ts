// The shared client, so this seed does not open a second PrismaClient that is
// never disconnected.
import prisma from "@packages/libs/prisma";
import { destinationHoldDaysFromStored } from "@packages/utils/seller-payout-destinations";

const initializeConfig = async () => {
  try {
    const existingConfig = await prisma.site_config.findFirst();
    if (!existingConfig) {
      await prisma.site_config.create({
        data: {
          categories: [
            "Craft Supplies & Tools",
            "Jewelry & Accessories",
            "Clothing & Fashion",
            "Art & Collectibles",
            "Bags & Purses",
            "Bath & Beauty",
            "Pet Supplies",
            "Home Decor",
            "Toys & Games",
            "Wedding",
          ],
          subCategories: {
            "Clothing & Fashion": [
              "Kids & Baby Clothing",
              "Women's Clothing",
              "Men's Clothing",
            ],
            "Jewelry & Accessories": [
              "Necklaces",
              "Bracelets",
              "Earrings",
              "Rings",
            ],
            "Home Decor": [
              "Candles & Holders",
              "Vases & Planters",
              "Throw Pillows",
              "Wall Art",
            ],
            "Art & Collectibles": [
              "Prints & Posters",
              "Photography",
              "Paintings",
              "Sculpture",
            ],
            "Bags & Purses": [
              "Backpacks",
              "Handbags",
              "Wallets",
              "Totes",
              "Belts",
              "Hats",
            ],
            "Craft Supplies & Tools": [
              "Sewing & Fiber",
              "Jewelry Making",
              "Art Supplies",
              "Metalworking",
              "Crafting",
              "DIY Kits",
            ],
            "Bath & Beauty": [
              "Makeup & Cosmetics",
              "Personal Care",
              "Fragrance",
              "Skincare",
              "Perfume",
              "Soaps",
            ],
            "Wedding": [
              "Invitations & Paper",
              "Gifts & Mementos",
              "Decorations",
              "Accessories",
              "Clothing",
              "Jewelry",
              "Shoes",
              "Bags",
            ],
            "Pet Supplies": [
              "Pet Clothing, Accessories & Shoes",
              "Pet Collars & Leashes",
              "Riding & Farm Animals",
              "Pet Health & Wellness",
              "Pet Furniture",
              "Pet Grooming",
              "Pet Toys",
            ],
            // Keyed by the category's own label. It said "Toys Games" here, without the ampersand, under a
            // category called "Toys & Games" - so a seller picking that category got an empty
            // subcategory list under a field the form requires, and could not list a toy at all.
            "Toys & Games": [
              "Sports & Outdoor Recreation",
              "Games & Puzzles",
              "Toys",
            ]

          },
          logo: "https://res.cloudinary.com/dxxzqzq9z/image/upload/v1722361800/logo_qzq9z.png",
          banner:
            "https://res.cloudinary.com/dxxzqzq9z/image/upload/v1722361800/banner_qzq9z.png",
        },
      });
    }
    // The destination hold moved from hours to days, and a rename in Mongo is a drop plus a create:
    // the document keeps `payoutDestinationHoldHours` and the new field arrives absent. This is the
    // one place the old number is converted and written back, at boot rather than on a read - a GET
    // that rewrites its own row is what prefetchers, retries and a console refresh multiply, and
    // `check-route-guards` refuses that shape. The readers convert too, so a row still in hours
    // answers in days whether or not this ran; this is what stops the old field mattering at all.
    const hold = await prisma.site_config.findFirst({
      select: { id: true, payoutDestinationHoldDays: true, payoutDestinationHoldHours: true },
    });
    if (hold?.id) {
      const converted = destinationHoldDaysFromStored({
        days: (hold as any).payoutDestinationHoldDays,
        hours: (hold as any).payoutDestinationHoldHours,
      });
      if (converted.fromHours) {
        // An hours value only answers when the days field is absent or out of band, so writing the
        // converted figure here cannot overwrite a decision an admin has made in days.
        await prisma.site_config.update({
          where: { id: hold.id },
          data: { payoutDestinationHoldDays: converted.days, payoutDestinationHoldHours: null },
        });
      }
    }
  } catch (error) {
    console.log("Error initializing site config:", error);
  }
};

export default initializeConfig;
