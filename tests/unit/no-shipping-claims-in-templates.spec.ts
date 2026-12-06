// Row 14: the platform charges no shipping (order total is subtotal minus
// coupon), so no customer email may promise free shipping or show a shipping
// fee. The cart, side cart, category bar and confirmation email were cleaned;
// the abandoned-cart recovery email still said "Free Shipping on orders over
// 1000 EGP", a third threshold, and it is a live template
// (order-lifecycle.job.ts sends 'abandoned-cart'). This scans every mail
// template so a claim cannot come back in one of them unnoticed.
import * as fs from 'fs';
import * as path from 'path';

const templateDir = path.join(__dirname, '../../packages/mail/templates');
const claimPattern = /free shipping|free delivery|shipping fee|shippingFee/i;

describe('no unsupported shipping claims in customer email (row 14)', () => {
  const templates = fs.readdirSync(templateDir).filter((name) => name.endsWith('.ejs'));

  it('finds the templates to scan', () => {
    expect(templates).toContain('abandoned-cart.ejs');
    expect(templates).toContain('order-confirmation.ejs');
  });

  it.each(templates)('%s makes no free-shipping or shipping-fee claim', (name) => {
    const source = fs.readFileSync(path.join(templateDir, name), 'utf8');
    expect(source).not.toMatch(claimPattern);
  });

  it('keeps the rest of the abandoned-cart reassurance line', () => {
    const source = fs.readFileSync(path.join(templateDir, 'abandoned-cart.ejs'), 'utf8');
    expect(source).toContain('30-Day Returns');
    expect(source).toContain('24/7 Support');
  });
});
