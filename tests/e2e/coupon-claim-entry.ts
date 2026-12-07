// Entry for tests/e2e/coupon-claim-races.mjs: runs N claims of one code in parallel
// through the real claimCouponForCheckout, against the real database, and prints
// what was admitted. Bundled by the check, never run on its own.
import { PrismaClient } from '@prisma/client';
import { claimCouponForCheckout, ensureCouponUsageDocument } from '../../apps/order-service/src/utils/coupon-claim';

const [mode, nRaw, tag] = process.argv.slice(2);
const n = Number(nRaw);
const hex = () => [...Array(24)].map(() => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');

(async () => {
  const prisma: any = new PrismaClient();
  const couponId = hex();
  const sameUser = hex();
  try {
    if (mode === 'per-user') {
      await ensureCouponUsageDocument({ prisma, couponId, userId: sameUser, perUserLimit: 1 });
    }
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        claimCouponForCheckout({
          prisma,
          couponId,
          userId: mode === 'per-user' ? sameUser : hex(),
          sessionId: `claim-${tag}-${couponId}-${i}`,
          perUserLimit: mode === 'per-user' ? 1 : null,
          maxUses: mode === 'cap' ? 1 : null,
          usedCount: 0,
        }),
      ),
    );
    const held = await prisma.coupon_claims.count({ where: { couponId } });
    const usage = await prisma.coupon_user_usage.findMany({ where: { couponId }, select: { count: true } });
    console.log(JSON.stringify({ admitted: results.filter((r: any) => r.ok).length, held, usage: usage.map((u: any) => u.count) }));
  } finally {
    await prisma.$disconnect();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
