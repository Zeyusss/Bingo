// Gives every existing shop a slug. Safe to run more than once.
// Run with: npx ts-node -r tsconfig-paths/register tools/backfill-shop-slugs.ts
import prisma from "../packages/libs/prisma";
import { generateUniqueSlug } from "../packages/utils/slug";

async function main() {
  const shops = await prisma.shops.findMany({
    where: { OR: [{ slug: null }, { slug: "" }] },
    select: { id: true, name: true },
  });
  console.log(`${shops.length} shops without a slug`);

  for (const shop of shops) {
    const slug = await generateUniqueSlug(prisma, shop.name);
    await prisma.shops.update({ where: { id: shop.id }, data: { slug } });
    console.log(`${shop.name} -> ${slug}`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
