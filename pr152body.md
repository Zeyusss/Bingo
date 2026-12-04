**What was wrong.**

1. A product image upload with no shop behind it recorded a row with `shopId: null`. That file has no owner, so no seller could ever delete it, and nothing in the row says who uploaded it.
2. Product creation attached image file ids with no ownership check at all. A shop that reused another shop's file id got a second row for the same file, and because the delete path accepted *any* matching row, that shop could then delete a file the other shop's product was still showing. The file is shared, so the other shop's product page broke.

**What changed.**

- `uploadProductImage` refuses with 403 when the seller has no shop, so every upload is owned from the moment it exists.
- Product creation checks every incoming file id against the images rows before the product is written. A file id owned by a different shop is refused with "Invalid image."; a row with no owner is claimed for this shop rather than left unattributed; a missing row is created with the shop id recorded.
- `deleteProductImage` now requires *every* row for the file to belong to this shop, and the cleanup deletes only this shop's rows, so a duplicate row from another shop is neither permission nor collateral.

**Tests.** `tests/unit/product-image-ownership.spec.ts`: owner recorded on upload, upload refused without a shop, delete removes only this shop's rows, delete refused when another shop holds a row for the same file, delete refused for a file id nobody recorded. 85 suites / 459 tests green.
