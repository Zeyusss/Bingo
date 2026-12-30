import { createHash } from "crypto";
import { normalizePhone, phoneVariants } from "../../utils/auth.helper";
import { signAccessToken } from "../../utils/access-token";
import { checkShopFields } from "@packages/libs/validation/shop-fields";
import {
  normalizeCountryCode,
  countryNameFor,
  STRIPE_CONNECT_COUNTRIES,
} from "@packages/libs/validation/country";
import { omitPassword } from "../../utils/omit-password";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import { logger } from "./shared";
import { clearAccountFailures, recordAccountFailure } from "../../middleware/accountAttemptLimiter";
import { bumpTokenVersionFromCookies } from "../../utils/logout-sessions";
import { issueRefreshToken, revokeRefreshTokensFromCookies } from "../../utils/refresh-tokens";
import { AuthError, ConflictError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Request, Response } from "express";
import { OTP_PURPOSE, checkOtpRestrictions, sendOtp, trackOtpRequests, validateRegistrationData, verifyUserRegistrationOtp as verifyOtp } from "../../utils/auth.helper";
import prisma from "@packages/libs/prisma";
import bcrypt from "bcryptjs";
import { DUMMY_PASSWORD_HASH } from "../../utils/dummy-password-hash";
import { hashPassword, rehashPasswordOnLogin } from "../../utils/password-hash";
import {
  clearAuthCookies,
  setAccessCookie,
  setRefreshCookie,
} from "../../utils/cookies/setCookie";

import { sendEmail } from "@packages/mail";
import { generateUniqueSlug } from "@packages/utils/slug";
import { stripe } from "./shared";
import {
  buildOnboardingUrls,
  summarizeStripeAccount,
} from "../../utils/stripe-connect-status";

// Sellers are stored by digits only. An Egyptian local number (010...) is
// first turned into its +20 form so the same phone is one record.
const sellerPhoneDigits = (value: unknown): string =>
  (normalizePhone(value) ?? String(value ?? "")).replace(/[^0-9]/g, "");

// register a new seller
export const registerSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    validateRegistrationData(req.body, "seller");
    const { email, name } = req.body;
    // The one form of the address this route reads and writes, so the existence check, the OTP
    // throttle keys and the row agree with the login lookup.
    const address = normaliseEmail(email);
    // Throttle first, and answer the same way whether or not the account
    // already exists: a different answer here is an enumeration oracle.
    await checkOtpRestrictions(address, OTP_PURPOSE.registerSeller, req.ip);
    await trackOtpRequests(address, OTP_PURPOSE.registerSeller, req.ip);

    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.sellers.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.sellers.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (existing.kind === "many") {
      console.error(
        `registerSeller: ${existing.rows.length} seller rows match one address (ids: ${collisionIds(existing.rows)}); refusing a second registration`,
      );
    }
    // A collision and a hit take the same path: two rows for one address is not a reason to
    // create a third account.
    const existingSeller = existing.kind !== "none";
    // Compare every form the same number can already be stored in, not only the
    // one this build writes: rows created before the Egyptian numbers were
    // normalised kept the local 0-prefixed form, and a check that only looks for
    // today's canonical form lets that number register a second account.
    const phoneInUse = existingSeller
      ? null
      : await prisma.sellers.findFirst({
          where: { phone_number: { in: phoneVariants(req.body.phone_number) } },
          select: { id: true, email: true, name: true },
        });
    // Neither duplicate sends its code to the address the caller typed, because for both
    // of them the answer used to be "no code at all" - and that is a dead end the person
    // cannot get out of (row 1751): the page says to check an inbox, and the inbox either
    // stays empty or belongs to nobody who can read it.
    if (existingSeller) {
      // The row whose address the code goes to. A collision still sends: the address is the one
      // both rows hold, and the person holding that inbox is the only one who can act on it.
      const holder = existing.kind === "one" ? existing.row : existing.rows[0];
      // The address is the account's own and the caller typed it, so sending there is not
      // a disclosure - it tells them nothing they cannot get by signing in - and it gives
      // a person who has forgotten the account a code they can act on. The budget above
      // already ran on this exact address: it is the one the caller typed, so the owner's
      // own key is the one that was checked and counted, and it is not counted twice.
      await sendOtp(holder.email, holder.name ?? "", "seller-activation-mail", OTP_PURPOSE.registerSeller, req.ip);
      return res.status(200).json({
        status: "success",
        message: "OTP sent to your email. Please check your inbox.",
      });
    }
    if (phoneInUse) {
      // The number belongs to another account. Sending nothing told this seller to check
      // an inbox that would stay empty forever: the address they typed is not the
      // account's, so no code could reach the person who owns the number.
      //
      // The code goes to the address that owns it - the only inbox that can prove
      // ownership of the number - and the answer is the fresh signup's, byte for byte, so
      // an anonymous caller still learns nothing about which numbers are registered.
      // Reading that code leads to verifySeller, which answers "A seller already uses this
      // phone number": that sentence is reachable only by someone holding the owner's
      // inbox, which is the point.
      //
      // The throttle below is not the owner's own budget. Every key in checkOtpRestrictions
      // and trackOtpRequests carries the client address (auth.helper.ts:106-107), so these
      // two calls spend the CALLER's bucket for the owner's address, not a budget the owner
      // holds. What that bounds is one caller pushing more than its own allowance of codes
      // into one inbox. What it does not bound: a caller who moves between addresses can
      // spend each one's allowance into that same inbox, and sendOtp stores the code under
      // otp:<scope>:<email> with no client address in the key, so every new code replaces
      // the one the owner may be about to enter. The fresh-signup path has the same shape
      // for the address the caller typed; this path only changes whose inbox receives it.
      //
      // A refused bucket answers exactly as a fresh signup does, and the code is simply not
      // sent: letting that error out would tell the caller the number is registered, which
      // is the one thing this endpoint must not say. A failed send is not caught here, so
      // it reaches next() the same way it does on the fresh path.
      let ownerCanBeMailed = true;
      try {
        await checkOtpRestrictions(phoneInUse.email, OTP_PURPOSE.registerSeller, req.ip);
        await trackOtpRequests(phoneInUse.email, OTP_PURPOSE.registerSeller, req.ip);
      } catch (budgetSpent) {
        ownerCanBeMailed = false;
        logger.error(`Seller signup: the code for a taken phone number was not sent: ${(budgetSpent as Error)?.message}`);
      }
      if (ownerCanBeMailed) {
        await sendOtp(phoneInUse.email, phoneInUse.name ?? "", "seller-activation-mail", OTP_PURPOSE.registerSeller, req.ip);
      }
      return res.status(200).json({
        status: "success",
        message: "OTP sent to your email. Please check your inbox.",
      });
    }
    await sendOtp(email, name, "seller-activation-mail", OTP_PURPOSE.registerSeller, req.ip);
    return res.status(200).json({
      status: "success",
      message: "OTP sent to your email. Please check your inbox.",
    });
  } catch (error) {
    return next(error);
  }
};

// verify seller registration OTP
export const verifySeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, otp, password, name, phone_number, country } = req.body;
    const address = normaliseEmail(email);
    if (!email || !otp || !password || !name || !phone_number || !country) {
      return next(
        new ValidationError(
          "Email, OTP, password, name, phone number and country are required",
        ),
      );
    }
    validateRegistrationData(req.body, "seller");
    // Prove the inbox first; only someone who read the OTP learns whether the
    // email or phone is already taken.
    await verifyOtp(email, otp, OTP_PURPOSE.registerSeller, req.ip);
    // Case-insensitive, like every other existence check: an exact normalised match is exactly
    // what misses a row written before this landed, and the answer here is a second account.
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.sellers.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.sellers.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (existing.kind === "many") {
      console.error(
        `verifySeller: ${existing.rows.length} seller rows match one address (ids: ${collisionIds(existing.rows)}); refusing a second account`,
      );
      return next(
        new ValidationError("This address matches more than one account. Please contact support."),
      );
    }
    if (existing.kind === "one") {
      return next(new ValidationError("Seller already exists with this email"));
    }
    // phone numbers come in with or without the leading + and with spacing;
    // compare every stored form and store the one canonical digit-only form
    const normalizedPhone = sellerPhoneDigits(phone_number);
    const phoneInUse = await prisma.sellers.findFirst({
      where: { phone_number: { in: phoneVariants(phone_number) } },
      select: { id: true },
    });
    if (phoneInUse) {
      return next(new ValidationError("A seller already uses this phone number"));
    }
    // The signup form sends the country's name ("Egypt"). Store the ISO code
    // Stripe needs, or the seller's Connect account can never be created.
    const countryCode = normalizeCountryCode(country);
    if (!countryCode) {
      return next(new ValidationError(`Unrecognized country: ${country}`));
    }
    const hashedPassword = await hashPassword(password);
    const seller = await prisma.sellers.create({
      // emailNormalised is written with the address itself, so the two cannot disagree.
      data: {
        name,
        email: address,
        emailNormalised: address,
        phone_number: normalizedPhone,
        country: countryCode,
        password: hashedPassword,
      },
    });

    const accessToken = signAccessToken(seller.id, "seller", (seller as any).tokenVersion);
    const refreshToken = await issueRefreshToken(seller.id, "seller", (seller as any).tokenVersion);
    setAccessCookie(res, "seller", accessToken);
    setRefreshCookie(res, "seller", refreshToken);

    return res.status(200).json({
      status: "success",
      message: "Seller registered successfully",
      seller: omitPassword(seller),
    });
  } catch (error) {
    return next(error);
  }
};

// create a new shop for seller
export const createShop = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { name, bio, address, opening_hours, website, category } = req.body;
    const sellerId = req.seller.id;
    if (!name || !bio || !address || !opening_hours || !category || !sellerId) {
      return next(new ValidationError("All fields are required"));
    }
    const shopFieldError = checkShopFields(req.body);
    if (shopFieldError) return next(new ValidationError(shopFieldError));

    const existingShop = await prisma.shops.findUnique({
      where: { sellerId },
      select: { id: true },
    });
    if (existingShop) {
      return next(new ConflictError("This seller already has a shop"));
    }
    const categoryArray = Array.isArray(category) ? category : [category];
    const shopData: any = {
      // Named rather than left to `@default(false)`: `shops.isDeleted` is an optional Boolean,
      // and the client refuses a shop create that omits it
      // (packages/libs/prisma/is-deleted-writer-guard.ts).
      isDeleted: false,
      name,
      slug: await generateUniqueSlug(prisma, name),
      bio,
      address,
      opening_hours,
      category: categoryArray,
      sellerId,
    };

    if (website && website.trim() !== "") {
      shopData.website = website;
    }

    // Two parallel creates can both pass the findUnique above; the unique
    // constraints let only one through. A sellerId collision is the 409 the
    // check meant to give; a slug collision retries once with a fresh slug.
    let shop;
    try {
      shop = await prisma.shops.create({
        data: shopData,
      });
    } catch (error: any) {
      if (error?.code !== "P2002") throw error;
      const target = String(error?.meta?.target ?? "");
      if (target.includes("slug")) {
        shopData.slug = await generateUniqueSlug(prisma, name);
        try {
          shop = await prisma.shops.create({
            data: shopData,
          });
        } catch (retryError: any) {
          if (retryError?.code !== "P2002") throw retryError;
          return next(new ConflictError("This seller already has a shop"));
        }
      } else {
        return next(new ConflictError("This seller already has a shop"));
      }
    }
    // The shop already exists at this point, so a mail problem must not fail the request.
    try {
      await sendEmail(
        req.seller.email,
        "Shop Created - Next Steps",
        "shop-created-mail",
        { name: req.seller.name, shopName: shop.name },
      );
    } catch (mailError) {
      logger.error(`Shop created but the welcome mail to ${req.seller.email} failed: ${(mailError as Error)?.message}`);
    }
    return res.status(201).json({
      status: "success",
      message: "Shop created successfully",
      shop,
    });
  } catch (error) {
    return next(error);
  }
};

// create stripe connect account link for seller
export const createStripeConnectLink = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = req.seller.id;
    if (!sellerId) {
      return next(new ValidationError("Seller ID is required"));
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
    });

    if (!seller) {
      return next(new ValidationError("Seller not found"));
    }

    // A seller who already started onboarding keeps that account: creating a
    // new one every call strands the old account and its payout details.
    let accountId = seller.stripeId;
    if (accountId) {
      try {
        await stripe.accounts.retrieve(accountId);
      } catch {
        // The stored account is gone from Stripe; onboard fresh.
        accountId = null;
      }
    }

    if (!accountId) {
      // Rows written before the country was normalized still hold a country
      // name; Stripe rejects anything that is not an ISO alpha-2 code.
      const countryCode = normalizeCountryCode(seller.country);
      if (!countryCode) {
        return next(
          new ValidationError(
            `The country on this account (${seller.country || "none"}) is not a country we can recognise. Update it and try again.`,
          ),
        );
      }
      if (!STRIPE_CONNECT_COUNTRIES.has(countryCode)) {
        return next(
          new ValidationError(
            `Card payments are not available in ${countryNameFor(countryCode)} yet: Stripe cannot open a payout account there. Your shop can still sell with cash on delivery.`,
          ),
        );
      }
      if (seller.country !== countryCode) {
        await prisma.sellers.update({
          where: { id: sellerId },
          data: { country: countryCode },
        });
      }

      let account;
      try {
        // Keyed on the seller AND the body, so a retry after a timeout replays
        // the account Stripe already created instead of opening a second one.
        // Without any key, a timeout that fires after Stripe created the account
        // leaves an orphan Connect account behind every retry, and the 4s client
        // timeout makes that likelier than the 8s one did.
        //
        // The body is in the key because Stripe binds a key to its parameters: a
        // create that failed on a bad email or a capability the country cannot
        // have, retried with corrected details, would answer with an idempotency
        // error instead of creating the account. A corrected attempt is a
        // different body, so it gets its own key and can succeed.
        const connectParams = {
          type: "standard" as const,
          email: seller?.email,
          country: countryCode,
          capabilities: {
            card_payments: { requested: true },
            transfers: {
              requested: true,
            },
          },
        };
        const connectBody = createHash("sha256")
          .update(JSON.stringify(connectParams))
          .digest("hex")
          .slice(0, 16);
        account = await stripe.accounts.create(connectParams, {
          idempotencyKey: `connect-account-${sellerId}-${connectBody}`,
        });
      } catch (error: any) {
        // Never let this pass as a generic failure: without this account the
        // seller cannot be paid by card at all.
        console.error(
          `Stripe Connect account creation failed for seller ${sellerId} (${countryCode}):`,
          error?.message ?? error,
        );
        return next(
          new ValidationError(
            `Stripe could not open a payout account for this shop: ${error?.message ?? "unknown error"}`,
          ),
        );
      }

      accountId = account.id;
      await prisma.sellers.update({
        where: { id: sellerId },
        data: { stripeId: account.id },
      });
    }

    const { refreshUrl, returnUrl } = buildOnboardingUrls(
      process.env.SELLER_ONBOARDING_URL,
    );
    const accountLink = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: refreshUrl,
      return_url: returnUrl,
      type: "account_onboarding",
    });

    return res.status(200).json({
      status: "success",
      message: "Stripe connect link created successfully",
      url: accountLink.url,
    });
  } catch (error) {
    return next(error);
  }
};

// What Stripe actually says about the seller's payout account. The onboarding
// return and refresh links land on a page that reads this instead of assuming
// the trip back means the account is ready.
export const getStripeConnectStatus = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = req.seller?.id;
    if (!sellerId) {
      return next(new ValidationError("Seller ID is required"));
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: { id: true, stripeId: true },
    });

    if (!seller) {
      return next(new ValidationError("Seller not found"));
    }

    if (!seller.stripeId) {
      return res.status(200).json({
        status: "success",
        stripe: summarizeStripeAccount(null),
      });
    }

    let account;
    try {
      account = await stripe.accounts.retrieve(seller.stripeId);
    } catch (error: any) {
      // The stored account no longer exists on Stripe. Reporting "connected"
      // here would tell the seller they can be paid when they cannot.
      logger.error(
        `Stripe account ${seller.stripeId} for seller ${sellerId} could not be read: ${error?.message ?? error}`,
      );
      return res.status(200).json({
        status: "success",
        stripe: summarizeStripeAccount(null, { accountGone: true }),
      });
    }

    return res.status(200).json({
      status: "success",
      stripe: summarizeStripeAccount(account),
    });
  } catch (error) {
    return next(error);
  }
};

// login seller
/**
 * The columns a seller login needs, and nothing else.
 *
 * `verificationStatus` is a Prisma enum, so a row carrying a value outside it cannot be
 * deserialized: the whole read throws PrismaClientUnknownRequestError before any password is
 * checked, and the login answered 500 "Internal Server Error" with nothing a seller or an
 * operator could act on. Selecting only these columns leaves the enum out of the read, which is
 * the one thing that makes such a row readable at all.
 */
const LOGIN_SELLER_SELECT = {
  id: true,
  password: true,
  email: true,
  name: true,
  isBlocked: true,
  isDeleted: true,
  tokenVersion: true,
} as const;

/**
 * Whether a failed read is this column being unreadable: a value in the row that this build's
 * generated client cannot convert - either outside the enum it knows, or of a type the enum cannot
 * take at all. Nothing else takes the path below, so a database that is down or a query that is
 * wrong still reaches the error handler as the 500 it is.
 */
const UNREADABLE_VERIFICATION_STATUS =
  /not found in enum [\u0027\u0022]?VerificationStatus[\u0027\u0022]?(?![\w])/i;

/** The value the client named, for the log line. Separate from the test above on purpose: a message
 * that names the enum without naming a value is still the same failure, and has to refuse by name. */
const NAMED_UNREADABLE_VALUE =
  /Value [\u0027\u0022]?([^\u0027\u0022]+?)[\u0027\u0022]? not found in enum [\u0027\u0022]?VerificationStatus[\u0027\u0022]?(?![\w])/i;

const unreadableVerificationStatus = (error: unknown): string | null => {
  const name = String((error as any)?.name ?? "");
  const code = String((error as any)?.code ?? "");
  const message = String((error as any)?.message ?? "");
  // Prisma's own error, either spelling of it. A value outside the enum arrives as
  // `PrismaClientUnknownRequestError`; a value of the wrong TYPE arrives as a known request error
  // with code P2023, and this guard recognised only the first - so a row holding an object reached
  // the error handler as a 500 with nothing a seller or an operator could act on, while the admin
  // panel read the same row, called it repairable and offered the repair. Two surfaces reading one
  // column and disagreeing about what a bad value means is the defect. The same pattern is in
  // apps/admin-service/src/controllers/admin/sellers.ts, where the panel asks the same question about
  // the same enum. Two copies rather than a shared module because the services do not import each
  // other's code; they are kept identical on purpose and each has its own cases.
  const prismaOwned = name.startsWith("PrismaClient") || code === "P2023";
  if (!prismaOwned) return null;
  // A value of the wrong type: the client cannot convert it at all and says so as inconsistent
  // column data naming the field. Bounded to this field for the same reason the enum test below is
  // bounded to this enum - another column's conversion failure is not this row's correction, and
  // telling a seller their verification record is at fault for it is a false statement to them and
  // a wrong instruction to support.
  //
  // No value is extracted from this message because it does not name one: the column could not be
  // read, so there is nothing to quote. The sentinel the enum path already uses when a message
  // names no value says exactly that, and the log line stays useful without it because it names
  // the seller.
  if (/inconsistent column data/i.test(message) && /verificationStatus/i.test(message)) {
    return "(value not named in the error)";
  }
  // The enum name arrives quoted by the client this build installs: captured on 2026-12-16 from
  // @prisma/client 6.10.1 against a seeded row, the message reads Value, the value in single
  // quotes, then "not found in enum" and the enum name in single quotes. A pattern that expected
  // the bare name matched nothing, so the refusal never fired and the login still answered the 500
  // it was added to replace - which is why the quotes are optional here rather than assumed absent.
  //
  // The quote characters are written as \u0027 and \u0022 rather than literally: the count-guard's
  // comment stripper reads a quote character as the start of a string literal, so a literal quote
  // inside a regex here blinds it to every statement after this line in the file, and it reported
  // this function's counted write as a dead entry. The escapes match the same characters.
  //
  // Anchored to the client's own sentence rather than to the phrase, and the same pattern as
  // apps/admin-service/src/controllers/admin/sellers.ts asks the same question about the same enum.
  // Unanchored, it matched an enum called VerificationStatusV2 and any prose that quoted "not found
  // in enum VerificationStatus", so a seller whose row reads fine could be refused a login by name
  // with a message about a record that needs no correcting. The end is deliberately not anchored: a
  // client that appends "Expected one of [...]" still recognises here, because a message this guard
  // refuses to recognise leaves a genuinely unreadable row answering the 500 this path replaced.
  //
  // Prose that quotes the phrase is refused by the identity gate above rather than by this pattern:
  // the message has to arrive inside an error the client names as its own before the pattern is asked
  // anything. That premise is an assumption and not a measurement - no case here puts prose inside a
  // Prisma-named error, so nothing would notice if one could arrive - and it is the second half of
  // what the tolerance above rests on, next to the gate itself. The admin service's copy of this
  // pattern carries the same note for the same reason, including what it asks of a reader: whoever
  // decides whether to widen or narrow either guard should weigh this premise as untested.
  if (!UNREADABLE_VERIFICATION_STATUS.test(message)) return null;
  // The value itself, with or without the quotes a client version may put round it, because the
  // log line is the only place it appears and an operator needs it to find the row. A message that
  // names the enum without naming a value still refuses by name - the failure is the same one - and
  // the log says so rather than inventing a value. That path was unreachable for one round while the
  // recogniser and the extractor shared a single pattern that required the value, which is why it
  // has its own case now.
  const named = NAMED_UNREADABLE_VALUE.exec(message);
  return named && named[1] ? named[1] : "(value not named in the error)";
};

/**
 * One refusal, two paths: the ordinary login answers it after the password, and the unreadable-row
 * path answers the same thing for a blocked row rather than pointing support at a record. The same
 * string in both places is the point - two copies would drift.
 */
const RESTRICTED_REFUSAL =
  "Your account is currently restricted. Please contact support or the site administration for assistance.";

/**
 * What a seller whose verification record cannot be read is told.
 *
 * The refusal is by name rather than as a 500, because this is a data fault an operator fixes and
 * a seller can only report. It is answered only after the password is verified - the address read
 * throws before anything else, so answering from the throw would tell an unauthenticated caller
 * that an address has a seller row.
 */
const UNREADABLE_STATUS_REFUSAL =
  "We can't open your seller account because its verification record needs correcting. Please contact support with the email you signed up with, and they will fix it.";

export const loginSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return next(new ValidationError("Email and password are required"));
    }

    const address = normaliseEmail(email);
    // One case-insensitive read: the spelling a locked-out person types is the ordinary lowercase
    // one, and the row they cannot reach is the one stored with a capital. `take: 2` is what makes
    // "more than one row holds this address" something this code can see.
    let match;
    try {
      match = await findByAddress(
        {
          byNormalised: (value) =>
            prisma.sellers.findMany({
              where: { emailNormalised: value },
              take: 2,
            }),
          byStoredEmail: (forms) =>
            prisma.sellers.findMany({ where: { email: { in: forms } }, take: 2 }),
        },
        email,
      );
    } catch (error) {
      const unreadable = unreadableVerificationStatus(error);
      // Anything that is not this one failure is not this login's to answer: a database that
      // cannot be reached must keep reaching the handler as the 500 it is.
      if (unreadable === null) throw error;
      // The row exists and cannot be read whole. Read the columns a login needs, which leaves the
      // enum out, and answer by name only to someone who proves the password.
      const readable = await findByAddress(
        {
          byNormalised: (value) =>
            prisma.sellers.findMany({
              where: { emailNormalised: value },
              select: LOGIN_SELLER_SELECT,
              take: 2,
            }),
          byStoredEmail: (forms) =>
            prisma.sellers.findMany({
              where: { email: { in: forms } },
              select: LOGIN_SELLER_SELECT,
              take: 2,
            }),
        },
        email,
      );
      if (readable.kind === "many") {
        console.error(
          `loginSeller: ${readable.rows.length} seller rows match one address (ids: ${collisionIds(readable.rows)}); refusing to sign in`,
        );
        await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
        await recordAccountFailure(address);
        return next(new AuthError("Invalid email or password"));
      }
      if (readable.kind !== "one") {
        // The readable read found nothing, so the throw was not about a row this address owns:
        // answer exactly as an unknown address does, and count it the same way.
        await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
        await recordAccountFailure(address);
        return next(new AuthError("Invalid email or password"));
      }
      const readableSeller = readable.row;
      const readableMatch = await bcrypt.compare(password, readableSeller.password!);
      if (!readableMatch) {
        // A wrong password on an unreadable row is the ordinary refusal: the seller does not learn
        // anything about the record from it, and neither does anyone guessing.
        await recordAccountFailure(address);
        return next(new AuthError("Invalid email or password"));
      }
      // The id and the value go to the log; the seller hears only what is answered below.
      // `verificationStatus` cannot be named here - reading it is what fails - so the value comes
      // from the error, which is the only place it appears.
      //
      // Logged before the branch rather than inside the 409 path: a row that is blocked AND
      // unreadable answers the restriction and returns above the old position, so the one record
      // that tells support the verification value is also broken never reached the log. An
      // operator lifted the block and the seller met the 409 on the next login, with nothing in
      // the log saying why.
      console.error(
        `loginSeller: seller ${readableSeller.id} carries a verificationStatus this build cannot read (${unreadable}); ${
          readableSeller.isBlocked || readableSeller.isDeleted ? "answered with the restriction, and the record still needs a hand correction" : "refused by name, and the record needs a hand correction"
        }`,
      );
      // A blocked or deleted account is the true fact, and it outranks a record this build cannot
      // read. The ordinary path answers the restriction after the password, and this row carries
      // the same flags in LOGIN_SELLER_SELECT - so a blocked seller who also has an unreadable
      // verificationStatus was being told to correct a record that is not their problem, and
      // support was pointed at it too.
      if (readableSeller.isBlocked || readableSeller.isDeleted) {
        return res.status(403).json({ message: RESTRICTED_REFUSAL, restricted: true });
      }
      return res.status(409).json({
        status: "error",
        message: UNREADABLE_STATUS_REFUSAL,
        accountStateUnreadable: true,
      });
    }
    if (match.kind === "many") {
      // The refusal a wrong password gets, at the same cost and counted the same way: answering
      // differently because of what the database holds is an oracle. Ids to the log only.
      console.error(
        `loginSeller: ${match.rows.length} seller rows match one address (ids: ${collisionIds(match.rows)}); refusing to sign in`,
      );
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      await recordAccountFailure(address);
      return next(new AuthError("Invalid email or password"));
    }
    const seller = match.kind === "one" ? match.row : null;

    if (!seller) {
      // Pay the same bcrypt cost as a real check, so the response time does not
      // answer whether this address has an account.
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      // Counted for invented addresses too, so the delay never says which
      // addresses are real.
      await recordAccountFailure(address);
      return next(new AuthError("Invalid email or password"));
    }
    const isMatch = await bcrypt.compare(password, seller.password!);
    if (!isMatch) {
      await recordAccountFailure(address);
      // AuthError, not ValidationError: a 400 here and a 401 for an unknown
      // email would tell the caller which addresses have accounts, which is the
      // one thing the two branches must not differ on.
      return next(new AuthError("Invalid email or password"));
    }
    await clearAccountFailures(address);
    if (match.kind === "one" && match.stored !== match.normalised) {
      try {
        await prisma.sellers.updateMany({
          where: { id: match.row.id, email: match.stored },
          // Both forms in one write: the address as stored, and the value every lookup asks for.
          data: { email: match.normalised, emailNormalised: match.normalised },
        });
      } catch (error: any) {
        // Best effort, and it must never fail the login: a second row already holding the
        // normalised form (P2002) is a collision to report, not a reason to refuse someone whose
        // password was right.
        console.error(
          `loginSeller: could not converge seller ${match.row.id} to the normalised address (${String(error?.code ?? error)}); the login continues`,
        );
      }
    }
    // Only someone who proved the password hears the account is restricted:
    // answering before the compare let anyone test an address for "exists but
    // blocked" without a password. admin.ts has always done it in this order.
    if (seller.isBlocked || seller.isDeleted) {
      return res.status(403).json({
        message: RESTRICTED_REFUSAL,
        restricted: true,
      });
    }

    // A hash written at another cost keeps this login's timing different from a
    // miss, so it is rewritten at the shared one now, after the restriction
    // check: an account that is not being let in has nothing written for it. The
    // write is conditional on the row still holding the hash this login verified,
    // so a password change that landed in between is not undone by the old one.
    const storedHash = seller.password;
    if (storedHash) {
      await rehashPasswordOnLogin(storedHash, password, (hashed) =>
        prisma.sellers.updateMany({
          where: { id: seller.id, password: storedHash },
          data: { password: hashed },
        }),
      );
    }
    clearAuthCookies(res);

    const accessToken = signAccessToken(seller.id, "seller", (seller as any).tokenVersion);

    const refreshToken = await issueRefreshToken(seller.id, "seller", (seller as any).tokenVersion);
    setAccessCookie(res, "seller", accessToken);
    setRefreshCookie(res, "seller", refreshToken);
    res.status(200).json({
      message: "Login Successful!",
      seller: { id: seller.id, email: seller.email, name: seller.name },
    });
  } catch (error) {
    return next(error);
  }
};

// get logged in seller
export const getSeller = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const seller = req.seller;

    let followersCount = 0;
    if (seller.shop?.id) {
      followersCount = await prisma.followers.count({
        where: {
          shopId: seller.shop.id,
        },
      });
    }

    const formattedSeller = {
      ...omitPassword(seller),
      followers: followersCount,
      shop: seller.shop
        ? {
            ...seller.shop,
            avatar:
              seller.shop.avatar?.url ||
              "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756",
            coverBanner:
              seller.shop.coverBanner ||
              "https://ik.imagekit.io/w7lwh7wre/cover-handmade.webp?updatedAt=175424311149",
          }
        : null,
    };

    return res.status(201).json({
      success: true,
      seller: formattedSeller,
    });
  } catch (error) {
    return next(error);
  }
};

// seller logout
export const logoutSeller = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    await revokeRefreshTokensFromCookies(req.cookies);
    // The access token is stateless, so revoking the refresh token alone leaves
    // it working for up to 15 more minutes. Logging out has to end the session,
    // not just the browser's copy of it.
    const { failed } = await bumpTokenVersionFromCookies(req.cookies);
    clearAuthCookies(res);
    return res.status(200).json({
      success: true,
      message: "Seller logged out successfully",
      // False when the cookies are gone but the access token could not be
      // invalidated: it stops working when it expires, at most 15 minutes.
      sessionEnded: failed === 0,
    });
  } catch (error) {
    return next(error);
  }
};
