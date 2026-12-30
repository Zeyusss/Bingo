import { checkNameEmail } from "../../utils/name-email";
import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import { retireSeller } from "./seller-retirement";
import { ConflictError, ValidationError } from "@packages/error-handler";
import { auditAdminAction } from "../../utils/admin-audit";
import { pathParam } from "@packages/middleware/params";
import { liveSellerIs, notDeletedRequired } from "@packages/libs/mongo/unset";
import {
  pickFields,
  sellerDetailSelect,
  sellerView,
  userView,
} from "@packages/libs/user-view";
import {
  countsAsSale,
  revenueOf,
} from "@packages/utils/order-status";
import { moneyStateOfStoredRow } from "@packages/utils/order-state";
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("admin-service");

// get all sellers
export const getAllSellers = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(req.query.limit as string) || 20),
    );
    const skip = (page - 1) * limit;
    const showDeleted = req.query.showDeleted === "true";
    // `isDeleted: false` is an equality, so a seller row written before the
    // column existed matched neither branch and was invisible in both lists.
    // The live branch is the shared not-deleted predicate, and it is not a fix
    // for those rows: measured, `{ isDeleted: { not: true } }` returns only
    // rows carrying false, so it reaches rows written with the column and cannot
    // reach a row written before it existed. The backfill is what fixes them
    // (row 276 open, row 247 partial). The deleted branch stays an equality on
    // true.
    const where = showDeleted ? { isDeleted: true } : { ...notDeletedRequired };

    const [sellers, totalSellers] = await Promise.all([
      prisma.sellers.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          email: true,
          createdAt: true,
          isDeleted: true,
          isBlocked: true,
          blockedAt: true,
          deletedAt: true,
          shop: {
            select: {
              name: true,
              avatar: true,
              address: true,
            },
          },
        },
      }),
      prisma.sellers.count({ where }),
    ]);

    const totalPages = Math.ceil(totalSellers / limit);
    res.status(200).json({
      success: true,
      data: sellers,
      meta: {
        totalSellers,
        currentPage: page,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Block/Unblock seller
export const blockSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return next(new ValidationError("Invalid seller ID format"));
    }
    const seller = await prisma.sellers.findUnique({ where: { id: sellerId } });
    if (!seller) {
      return next(new ValidationError("Seller not found"));
    }
    // The write is conditional on the state this handler read (row 360). The
    // block flag and the verification pair are derived from `seller`, so a
    // verification review or another admin landing between the read and this
    // write would otherwise be overwritten by a decision taken on the old row:
    // approve a blocked seller in that window and the block would write
    // isVerified false with verificationStatus Approved, a pair the rest of the
    // app reads as "verified but no badge". Matching the two fields we derive
    // from turns that into a miss, and a miss is refused below rather than
    // written. A transaction was the other option and it would have worked: a
    // read-then-write inside one takes a snapshot, and a concurrent commit to the
    // same document aborts it with a write conflict. The conditional write is the
    // better tool here - one filter instead of a retry loop, a failure the admin
    // can act on, and nothing paid when nothing raced - not a workaround for a
    // transaction that could not do the job.
    //
    // The guard cannot be weakened by an undefined value: Prisma drops an
    // undefined key from a `where`, and both fields are required with defaults in
    // the schema, so no row can be missing either one.
    let updatedSeller: any;
    try {
      updatedSeller = await prisma.sellers.update({
        // The row the table prints, not the row minus its password: a column
        // added to `sellers` later must not arrive here by default, and the
        // verification documents on that model never do.
        select: sellerView("adminMutation"),
        where: {
          id: sellerId,
          isBlocked: seller.isBlocked,
          verificationStatus: seller.verificationStatus,
        },
        data: {
          isBlocked: !seller.isBlocked,
          blockedAt: !seller.isBlocked ? new Date() : null,
          // A blocked seller must not keep showing a verified badge: the badge
          // is the promise we made to buyers. Unblocking does not hand it back -
          // an admin approves them again through the verification review.
          //
          // isVerified and verificationStatus are two words for one fact, so they
          // move together here: an Approved seller goes back to Pending, the state
          // that says "waiting for an admin to approve again". Left at Approved,
          // the verification stats and the status filter counted a seller who
          // cannot sell, and after an unblock the seller's own page showed
          // "Approved" with no badge. Any other status is left as it is: a
          // Rejected or Pending seller was never verified, so there is nothing
          // to move. Row 319.
          ...(seller.isBlocked
            ? {}
            : {
                isVerified: false,
                ...(seller.verificationStatus === "Approved"
                  ? { verificationStatus: "Pending" as const }
                  : {}),
              }),
        },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        // The row moved under us, or was removed. Refusing is the honest
        // answer: the admin is looking at a seller that is no longer in the
        // state their click was made against.
        return next(
          new ConflictError(
            "This seller changed while the request was in flight. Reload and try again.",
          ),
        );
      }
      throw error;
    }
    await auditAdminAction(
      req,
      updatedSeller.isBlocked ? "seller.block" : "seller.unblock",
      { type: "seller", id: sellerId, label: updatedSeller.email },
    );

    res.status(200).json({
      success: true,
      message: `Seller ${updatedSeller.isBlocked ? "blocked" : "unblocked"} successfully`,
      seller: pickFields(updatedSeller, sellerView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Delete seller
export const deleteSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    const seller = await retireSeller(sellerId, { purgeProducts: true });
    if (!seller) {
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });
    }
    await auditAdminAction(req, "seller.delete", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    res.status(200).json({
      success: true,
      message: "Seller, shop, and products soft deleted",
    });
  } catch (error) {
    return next(error);
  }
};

// Update seller
export const updateSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    const { name, email } = req.body;

    const fieldError = checkNameEmail(req.body);
    if (fieldError) {
      return res.status(400).json({ status: "error", message: fieldError });
    }

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    let seller: any;
    try {
      seller = await prisma.sellers.update({
        select: sellerView("adminMutation"),
        where: { id: sellerId },
        data: { name, email },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Seller not found" });
      }
      if (error?.code === "P2002") {
        return res
          .status(400)
          .json({ success: false, message: "Email is already in use" });
      }
      throw error;
    }
    await auditAdminAction(req, "seller.update", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    res.status(200).json({
      success: true,
      message: "Seller updated successfully",
      seller: pickFields(seller, sellerView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Demote seller to user
export const demoteSellerToUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    const seller = await prisma.sellers.findUnique({ where: { id: sellerId } });
    if (!seller) {
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });
    }
    // The row this creates is an account, so its address has to be the compared form or the
    // person an admin just demoted cannot sign in to the account the admin just made: the
    // equality lookup would never find a row with no normalised value, and the probe asks for
    // the exact stored string.
    const address = normaliseEmail(seller.email);
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({ where: { emailNormalised: value }, take: 2 }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      seller.email,
    );
    if (existing.kind === "many") {
      console.error(
        `demoteSellerToUser: ${existing.rows.length} user rows match one address (ids: ${collisionIds(existing.rows)}); refusing the demotion`,
      );
      return res.status(400).json({
        success: false,
        message: "This address matches more than one account. Please contact support.",
      });
    }
    if (existing.kind === "one") {
      return res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
    }
    const user: any = await prisma.users.create({
      select: userView("adminMutation"),
      data: {
        name: seller.name,
        email: address,
        emailNormalised: address,
        password: seller.password,
        role: "user",
      },
    });
    await retireSeller(sellerId, { purgeProducts: false });
    await auditAdminAction(req, "seller.demote_user", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });
    res.status(200).json({
      success: true,
      message: "Seller demoted to user",
      user: pickFields(user, userView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Restore soft-deleted seller
export const restoreSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    let seller: any;
    try {
      seller = await prisma.sellers.update({
        select: {
          ...sellerView("adminMutation"),
          // Only what the restore below reads off the shop: its id and the
          // moment it was retired.
          shop: { select: { id: true, deletedAt: true } },
        },
        where: { id: sellerId },
        data: { isDeleted: false, deletedAt: null },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Seller not found" });
      }
      throw error;
    }
    // What the restore brought back, and what it left behind. The two zeros are
    // different facts: a shop with nothing hidden needs no restore, and a shop
    // whose rows are still hidden is a restore that missed. This handler used to
    // report "Seller, shop, and products restored" for both.
    let broughtBack = 0;
    let stillHidden = 0;
    if (seller.shop) {
      // The moment the shop was retired, captured before it is cleared: the
      // products hidden by that retirement carry the same deletedAt.
      const retiredAt = seller.shop.deletedAt;
      await prisma.shops.update({
        where: { id: seller.shop.id },
        data: { isDeleted: false, deletedAt: null },
      });
      // Only the products the retirement hid come back. Products the seller
      // deleted on purpose carry their own deletedAt and stay deleted.
      //
      // A retirement writes the timestamp onto the products only when it also
      // purges them; a plain retire (and every retire before that stamp
      // existed) leaves them with no date, so the date alone would restore an
      // empty shop. Matching a missing date is safe because the seller's own
      // delete always stamps one.
      const hiddenByRetirement = [
        { deletedAt: null },
        { deletedAt: { isSet: false } },
        ...(retiredAt ? [{ deletedAt: retiredAt }] : []),
      ];
      const restoredProducts = await prisma.products.updateMany({
        where: {
          shopId: seller.shop.id,
          isDeleted: true,
          OR: hiddenByRetirement,
        },
        data: { isDeleted: false, deletedAt: null },
      });
      broughtBack = Number(restoredProducts?.count ?? 0);
      stillHidden = Number(
        await prisma.products.count({
          where: { shopId: seller.shop.id, isDeleted: true },
        }),
      );
    }
    await auditAdminAction(req, "seller.restore", {
      type: "seller",
      id: sellerId,
      label: seller.email,
    });

    let message = "Seller restored";
    if (seller.shop) {
      if (broughtBack === 0 && stillHidden > 0) {
        logger.error(
          `Restore of seller ${sellerId} matched no products while ${stillHidden} are still hidden in shop ${seller.shop.id}`,
        );
        message = `Seller and shop restored, but no products matched the restore and ${stillHidden} are still hidden`;
      } else if (broughtBack === 0) {
        message = "Seller and shop restored; no products were hidden";
      } else {
        message = `Seller, shop and ${broughtBack} product${broughtBack === 1 ? "" : "s"} restored`;
      }
    }

    res.status(200).json({
      success: true,
      message,
      seller: pickFields(seller, sellerView("adminMutation")),
    });
  } catch (error) {
    return next(error);
  }
};

// Get full seller details (with shop and products)
export const getSellerDetails = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid sellerId format" });
    }

    // The panel that would let a person repair an unreadable verificationStatus was the read
    // that threw: the detail view selects the enum column, so one value outside the enum made
    // the whole row unopenable. The fallback is narrow on purpose - only the enum error takes
    // it - and it returns the row without the column plus the stored value read raw, so an
    // admin can see what is actually there before choosing a replacement.
    let unreadableVerificationStatus: { storedValue: unknown; absent: boolean; error?: string } | null = null;
    let seller: any;
    try {
      seller = await prisma.sellers.findUnique({
        // A whole-object detail screen, projected explicitly: the view is the
        // response, and the query adds the shop's orders the totals below are
        // summed from, which the response does not carry.
        select: sellerDetailSelect(),
        where: { id: sellerId },
      });
    } catch (error) {
      if (!isUnreadableVerificationStatus(error)) throw error;
      const { verificationStatus: _unreadable, ...readableSelect } = sellerDetailSelect() as Record<string, unknown>;
      seller = await prisma.sellers.findUnique({
        where: { id: sellerId },
        select: readableSelect as any,
      });
      if (seller) {
        const stored = await storedVerificationStatus(sellerId);
        unreadableVerificationStatus = {
          storedValue: stored.value ?? null,
          absent: Boolean(stored.absent),
          ...(stored.error ? { error: stored.error } : {}),
        };
        // The column is not in the row the response is built from, so the view has nothing to
        // project for it: an absent field would read as "never set", which is a different fact.
        seller = { ...seller, verificationStatus: null };
      }
    }
    if (!seller)
      return res
        .status(404)
        .json({ success: false, message: "Seller not found" });

    // The totals below are summed from the query's rows, before the response
    // view drops the shop's orders and products. That is the same decision the
    // user detail makes the other way round, and it is safe here for the same
    // reason it is unsafe there: what leaves is a number, not a row field, so no
    // column the view dropped can ride out inside it.
    let totalShopSales = 0;
    // Distinct buyers, not orders (row 422): a buyer who ordered forty times is
    // one buyer. Counted over the same sale orders as the sales total.
    const buyerIds = new Set<string>();
    if (seller.shop && seller.shop.orders) {
      for (const order of seller.shop.orders) {
        // The shared predicate, not a second spelling of it: this loop used to
        // decide "is this a sale" on its own, which is how the two drifted.
        if (!countsAsSale(order)) continue;
        totalShopSales += revenueOf(order, moneyStateOfStoredRow(order));
        if (order.userId) buyerIds.add(String(order.userId));
      }
    }

    let totalProductValue = 0;
    if (seller.shop && seller.shop.products) {
      for (const prod of seller.shop.products) {
        if (!prod.isDeleted) {
          // Row 423: the sale price when there is one, the regular price
          // otherwise - sale_price is optional, so `|| 0` read 0 for every shop
          // not running a discount. A sale price is capped at the regular price,
          // the rule the cart and the charge use.
          const regular = Number(prod.regular_price);
          const sale = prod.sale_price;
          const hasRegular = Number.isFinite(regular);
          totalProductValue +=
            sale != null
              ? hasRegular
                ? Math.min(sale, regular)
                : sale
              : hasRegular
                ? regular
                : 0;
        }
      }
    }

    let totalPurchasesAnalytics = 0;
    if (
      seller.shop &&
      seller.shop.products &&
      seller.shop.products.length > 0
    ) {
      const productIds = seller.shop.products.map((p: any) => p.id);
      const analytics = await prisma.productAnalytics.findMany({
        where: { productId: { in: productIds } },
        select: { purchases: true },
      });
      totalPurchasesAnalytics = analytics.reduce(
        (sum, a) => sum + (a.purchases || 0),
        0,
      );
    }

    res.status(200).json({
      success: true,
      seller: pickFields(seller, sellerView("adminDetail")),
      // Present only when the typed read refused the row: the panel shows this instead of a
      // status, names the stored value, and offers the repair.
      ...(unreadableVerificationStatus ? { verificationStatusUnreadable: unreadableVerificationStatus } : {}),
      totalShopSales,
      uniqueBuyersCount: buyerIds.size,
      totalProductValue,
      totalPurchasesAnalytics,
    });
  } catch (error) {
    return next(error);
  }
};

// ---------------------------------------------------------------------------
// A seller row whose `verificationStatus` this build cannot read.
//
// The enum is a Prisma enum, so a row carrying a value outside it cannot be
// deserialised at all: every read that selects the column throws
// PrismaClientUnknownRequestError before any field is returned. The login refuses
// such a seller by name and tells them to contact support; the admin list still
// finds them, because its select omits the column; and this panel - the one that
// would let a person repair the row - was the read that threw.
//
// The fallback is deliberately narrow. It fires on that error and no other, so a
// database that is down, a query that is wrong or a permission that is missing
// still reaches the error handler as the failure it is rather than being relabelled
// "unreadable". What it returns is the row without the column plus the stored value
// read through the raw client, because the typed client is the thing that refuses
// it: an admin choosing a replacement value has to see what is actually there.

/** The values this build's client knows. The repair refuses anything else. */
export const VERIFICATION_STATUSES = [
  "None",
  "Pending",
  "Approved",
  "Rejected",
  "RequiresResubmission",
] as const;

export type VerificationStatusValue = (typeof VERIFICATION_STATUSES)[number];

/**
 * Whether a failed read is this column being unreadable: a value in the row that this build's
 * generated client cannot convert - either outside the enum it knows, or of a type the enum cannot
 * take at all. Nothing else takes the fallback below, so a database that is down or a query that is
 * wrong still reaches the error handler as the 500 it is.
 */
export const isUnreadableVerificationStatus = (error: unknown): boolean => {
  const name = String((error as any)?.name ?? "");
  const code = String((error as any)?.code ?? "");
  const message = String((error as any)?.message ?? "");
  // Prisma's own error, either spelling of it. A value outside the enum arrives as
  // `PrismaClientUnknownRequestError`; a value of the wrong TYPE arrives as a known request error
  // with code P2023, and until this accepted that code the guard recognised only the first - so a
  // row holding an object made the details read throw the very 409 this panel exists to replace.
  const prismaOwned = name.startsWith("PrismaClient") || code === "P2023";
  if (!prismaOwned) return false;
  // A value of the wrong type: the client cannot convert it at all and says so as inconsistent
  // column data naming the field. Bounded to this field for the same reason the enum test below is
  // bounded to this enum - another column's conversion failure is not this row's repair.
  if (/inconsistent column data/i.test(message) && /verificationStatus/i.test(message)) return true;
  // The client quotes the enum name; the quotes are optional here because a
  // version that stops quoting it is the same failure, and a guard that expected
  // one spelling is how the login fix missed every real row.
  //
  // What this recognises is the phrase, bounded on the enum name, inside an error that says it is
  // Prisma's. The name is what the row is about: unbounded, an enum called VerificationStatusV2
  // matched and a row that reads fine could be offered as unreadable, then sent to a repair that
  // refuses it. `(?![\w])` is that bound.
  //
  // The phrase itself is accepted with or without the `Value ...` lead-in, and the end is not
  // anchored, because both of those are the same trade: a spelling this guard refuses to recognise
  // makes a genuinely unreadable row read as fine, which is the 500 this panel was built to replace.
  // A front anchor on `Value ...` was tried and refused for exactly that reason - a client that
  // words the sentence without it read as fine, and no case could see it.
  //
  // Prose that quotes the phrase cannot reach here: the gate above has already established the error
  // is Prisma's own, which is the discriminator this rests on rather than the sentence's shape.
  //
  // That premise is an assumption and not a measurement: no case in the tree puts prose inside an
  // error the client names as its own, so nothing here would notice if one could arrive. The safety
  // of the tolerance above is the identity gate plus that untested premise, and a reader deciding
  // whether to widen or narrow this guard should weigh the second one as untested.
  //
  // The same pattern is in apps/auth-service/src/controllers/auth/seller.ts, where the login asks the
  // same question about the same enum. Two copies rather than a shared module because the services do
  // not import each other's code; they are kept identical on purpose and each has its own cases.
  return /not found in enum [\u0027\u0022]?VerificationStatus[\u0027\u0022]?(?![\w])/i.test(message);
};

/**
 * The stored value of the column, read without the typed client.
 *
 * `absent` and a null `value` are different facts - a column never written versus
 * one written empty - and an admin repairing the row needs the difference, so this
 * reports both rather than flattening them. A read that fails says so instead of
 * pretending the field is empty.
 */
export const storedVerificationStatus = async (
  sellerId: string,
): Promise<{ value?: unknown; absent?: boolean; error?: string }> => {
  try {
    const answer = (await (prisma as any).sellers.aggregateRaw({
      pipeline: [{ $match: { _id: { $oid: sellerId } } }, { $project: { verificationStatus: 1 } }],
    })) as any[];
    const row = Array.isArray(answer) ? answer[0] : undefined;
    if (!row) return { error: "the seller document was not found" };
    if (row.verificationStatus === undefined) return { value: null, absent: true };
    return { value: row.verificationStatus, absent: false };
  } catch (error: any) {
    return { error: `the stored value could not be read: ${error?.message ?? error}` };
  }
};

/**
 * What the repair tells the admin when the stored status is one it will not overwrite.
 *
 * Four shapes reach this refusal and they are not one fact, so the sentence names the one it read
 * instead of asserting that the value reads. A member of the enum is a review decision; a column
 * never written reads as its default; the empty string and a value of any other type are neither -
 * they are a row nothing here can classify. The sentence used to say "a value this build reads" for
 * all four, which is false for the empty string and for every non-string, on the one screen where
 * the admin cannot check it against the database.
 */
/**
 * How much of a stored value the refusal shows: 60 characters in total, the marker included.
 *
 * The value is shown so an admin can identify the row, not so the row can be reproduced - a stored
 * object can be kilobytes long, and a fragment cut at a fixed count with no marker reads as the
 * whole value, which is a claim about a row nobody checked. The budget is the whole fragment rather
 * than the slice, because a constant of 60 that renders 63 characters on the screen is a number the
 * code and the admin disagree about.
 *
 * The shape that reaches this is an object or an array in the column: a plain string that is not a
 * member of the enum takes the repair path instead, and a string that is a member is short. So the
 * value shown here is JSON, and a cut through it is what the marker exists to disclose.
 */
export const STORED_VALUE_SHOWN_CHARS = 60;

const shownStoredValue = (value: unknown): string => {
  const json = JSON.stringify(value ?? null) ?? "null";
  return json.length <= STORED_VALUE_SHOWN_CHARS
    ? json
    : `${json.slice(0, STORED_VALUE_SHOWN_CHARS - 3)}...`;
};

export const unrepairableVerificationStatusSentence = (stored: {
  value?: unknown;
  absent?: boolean;
}): string => {
  const shown = stored.absent
    ? "absent, which reads as its default"
    : `${typeof stored.value} ${shownStoredValue(stored.value)}`;
  return (
    `This seller's verification status is stored as ${shown}, and this repair only replaces a status this build cannot read. ` +
    "A status that reads is a review decision rather than a repair: use the verifications screen, which records the reviewer, the time and the notes, and sets the flags an approved seller needs. " +
    "A value of any other shape is a row for a person, because a write over something nothing here can classify would be a guess about the row."
  );
};

/**
 * What a count-0 repair tells the admin, from the state that made it match no row.
 *
 * The refusal is right in every arm - a blocked or deleted seller's verification is not something
 * this console moves, and the approve path refuses a blocked seller outright - so what was wrong
 * was only the explanation. `null` is the row not being there to read, which is the one arm that
 * cannot be described from it, so it keeps the sentence that claims nothing beyond "check it".
 */
export const repairZeroRowSentence = (
  row: { isBlocked?: boolean | null; isDeleted?: boolean | null } | null,
): string => {
  if (row?.isBlocked) {
    return "This seller is blocked, so their verification status is not something this console moves while the block is on. Nothing was written.";
  }
  if (row?.isDeleted) {
    return "This seller is deleted, so their verification status is not something this console repairs. Nothing was written.";
  }
  return "This seller row changed while it was being repaired, so nothing was written. Reload and check the row before trying again.";
};

/**
 * Repair a verificationStatus this build cannot read.
 *
 * One value on one row, and refused if the row moved: the pin is the `updatedAt`
 * the repair read, so two admins opening the same broken seller cannot both write
 * and the second is told the row changed rather than silently overwriting the
 * first. The write is followed by a read that converts - the repair is only
 * reported as done when the row now deserialises, which is the same "verified"
 * half `recordVerifiedRepair` uses for unreadable cases.
 *
 * The audit row is the record: it names the admin, the target and both values, in
 * the vocabulary the audit log keeps (fixed words, never free text).
 */
export const repairVerificationStatus = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");
    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return next(new ValidationError("Invalid seller id format"));
    }
    const value = String(req.body?.verificationStatus ?? "");
    if (!(VERIFICATION_STATUSES as readonly string[]).includes(value)) {
      return next(
        new ValidationError(
          `verificationStatus must be one of ${VERIFICATION_STATUSES.join(", ")}`,
        ),
      );
    }

    const current = await prisma.sellers.findUnique({
      where: { id: sellerId },
      // No enum column in this select: the row is unreadable precisely because of it.
      select: { id: true, updatedAt: true },
    });
    if (!current) {
      return res.status(404).json({ success: false, message: "Seller not found" });
    }
    const stored = await storedVerificationStatus(sellerId);
    // A repair must verify the condition it repairs, or it is just a second writer of a column
    // that has an owner. Three states are refused here and each one is a different mistake:
    //
    // - the stored value reads as a member of the enum: that row's status is a REVIEW DECISION,
    //   not an unreadable record, and the verifications screen is the only path that records who
    //   reviewed it, when, and why. Writing the column from here would be a second way to reach
    //   `Approved` - and `accountCheckRefusal` (packages/utils/seller-payout-destinations.ts)
    //   treats exactly that value as "a person reviewed the identity", while `isVerified`, the
    //   reviewer and the timestamps stay untouched. A payout destination would be recordable as
    //   verified on documents nobody looked at.
    // - the stored value could not be read at all: nothing here knows whether there is anything
    //   to repair, and a write on that information is a guess about a row.
    // - the column is absent: it reads as its default, which is a legal state rather than an
    //   unreadable one.
    const storedValue = typeof stored.value === "string" ? stored.value : null;
    if (stored.error) {
      // No instruction, because the screen does the work: the repair control's error branch
      // re-reads the seller's details, so the panel shows the row the refusal is about instead of
      // the one it read before. Asking the reader to close the panel and open the seller again
      // would be telling them to do what the code can do.
      return res.status(409).json({
        success: false,
        message:
          "The stored verification status could not be read, so nothing was written.",
      });
    }
    // The sentence names which of the states above it read rather than asserting that the value
    // reads, because `!storedValue` is also true for the empty string - which is not a member of the
    // enum - and for a value of any other type. One message, true for all of them, and no fourth arm
    // that would have to decide what a number in an enum column means.
    if (!storedValue || (VERIFICATION_STATUSES as readonly string[]).includes(storedValue)) {
      return res.status(409).json({
        success: false,
        message: unrepairableVerificationStatusSentence(stored),
      });
    }

    const written = await prisma.sellers.updateMany({
      // The live-seller clause comes from the shared module, not written here: `isBlocked: false`
      // and the not-deleted arm are one definition (packages/libs/mongo/unset.ts), and a second
      // spelling in a controller is exactly what seller-not-deleted-absent.spec.ts exists to catch.
      // It is also the approve path's own intent - verifications.ts refuses a blocked seller
      // outright - so a blocked seller's verification is not something this console moves.
      where: { id: sellerId, updatedAt: current.updatedAt, ...liveSellerIs },
      data: { verificationStatus: value as VerificationStatusValue },
    });
    if ((written?.count ?? 0) === 0) {
      // Zero rows is more than one fact: the where pins the version AND the live-seller clause, so
      // the row either moved or is blocked or deleted. The sentence named the first for all three,
      // and a blocked seller is a stable state - the admin reloads, retries, and is told the row
      // changed again with no way to learn what is actually wrong. Read after the zero count
      // rather than before it, because this is the state that made it match nothing.
      const after = await prisma.sellers
        .findUnique({ where: { id: sellerId }, select: { isBlocked: true, isDeleted: true } })
        // A flags read that fails is not a reason to turn a handled refusal into a 500; the
        // sentence below says nothing false about a state it could not read.
        .catch(() => null);
      return res.status(409).json({ success: false, message: repairZeroRowSentence(after) });
    }

    // The repair is only done when the row converts. A write that landed and still
    // does not read back is a different fault, and saying "repaired" would be a
    // claim about a state nobody checked.
    let repaired = false;
    try {
      const check = await prisma.sellers.findUnique({
        where: { id: sellerId },
        select: { id: true, verificationStatus: true },
      });
      repaired = String(check?.verificationStatus ?? "") === value;
    } catch (error) {
      logger.error(
        `Repair of seller ${sellerId} wrote ${value} and the row still does not read: ${String((error as any)?.message ?? error)}`,
      );
    }
    if (!repaired) {
      return res.status(409).json({
        success: false,
        message:
          "The new value was written but the seller row still cannot be read, so this is not reported as repaired. A person has to look at the document.",
      });
    }

    await auditAdminAction(
      req,
      "verification.repair_unreadable",
      { type: "verification", id: sellerId, label: null },
      {
        statusFrom: typeof stored.value === "string" ? stored.value : null,
        statusTo: value,
        wasAbsent: Boolean(stored.absent),
      },
    );

    return res.status(200).json({
      success: true,
      seller: { id: sellerId, verificationStatus: value },
    });
  } catch (error) {
    return next(error);
  }
};
