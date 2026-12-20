import type { Prisma } from "@prisma/client";
import { NotFoundError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { normalizePhone } from "../../utils/auth.helper";
import { pathParam } from "@packages/middleware/params";

const ADDRESS_LABELS = ["Home", "Work", "Other"];

// Accepts a real boolean or the strings a form sends, and nothing else.
const parseBoolean = (value: unknown): boolean | undefined => {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
};
const ADDRESS_TEXT_FIELDS = ["name", "phone", "street", "city", "state", "zip", "country"];

// Text fields must be plain strings of a sane length; the label is one of the enum values.
// Returns an error message, or null when the input is fine.
export function checkAddressInput(body: any, requireAll: boolean): string | null {
  if (body.label !== undefined || requireAll) {
    if (!ADDRESS_LABELS.includes(body.label)) {
      return "Address label must be Home, Work or Other.";
    }
  }
  for (const field of ADDRESS_TEXT_FIELDS) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.length > 200) {
      return `Address ${field} isn't valid.`;
    }
    // An empty string is not an edit: it used to blank a saved field, so a
    // form that left one input empty wiped the address it was editing.
    if (value.trim().length === 0) {
      return `Address ${field} can't be empty.`;
    }
    if (field === "phone" && normalizePhone(value) === null) {
      return "Invalid phone number format";
    }
  }
  return null;
}

// add new address
export const addUserAddress = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const { label, name, phone, street, city, state, zip, country, isDefault } =
      req.body;
    if (!label || !name || !street || !city || !state || !zip || !country) {
      return next(new ValidationError("All fields are required"));
    }
    const inputError = checkAddressInput(req.body, true);
    if (inputError) return next(new ValidationError(inputError));
    const count = await prisma.address.count({ where: { userId } });
    if (count >= 3) {
      return next(new ValidationError("You can only have up to 3 addresses."));
    }
    // The first address an account saves is its default. With the column default
    // false and every writer writing the field explicitly, an account would
    // otherwise start with no default at all and the cart would fall back to
    // whichever address came first - a state nobody chose.
    const makeDefault = parseBoolean(isDefault) === true || count === 0;
    // One transaction: clearing the old default and writing the new one are two
    // statements, and a failure between them would leave the account with no
    // default at all.
    const newAddress = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (makeDefault && count > 0) {
        // Keyed on the user, not on `isDefault: true`: a row whose value is
        // absent cannot be matched by a filter on true, and the schema default
        // made it read as the default anyway - so two rows read as default and
        // the cart preselected whichever came first.
        await tx.address.updateMany({
          where: {
            userId,
          },
          data: {
            isDefault: false,
          },
        });
      }
      return tx.address.create({
        data: {
          userId,
          label,
          name,
          phone: normalizePhone(phone) as string,
          street,
          city,
          state,
          zip,
          country,
          isDefault: makeDefault,
        },
      });
    });
    res.status(200).json({
      success: true,
      address: newAddress,
    });
  } catch (error) {
    return next(error);
  }
};

// edit user address
export const editUserAddress = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const addressId = pathParam(req, "addressId");
    const { label, isDefault } =
      req.body;

    if (!userId) return next(new ValidationError("User not authenticated"));
    const inputError = checkAddressInput(req.body, false);
    if (inputError) return next(new ValidationError(inputError));
    if (!addressId) return next(new ValidationError("Address ID is required"));
    if (!/^[0-9a-fA-F]{24}$/.test(addressId)) {
      return next(new ValidationError("Invalid address ID format"));
    }
    const address = await prisma.address.findFirst({
      where: { id: addressId, userId },
    });
    if (!address)
      return next(new NotFoundError("Address not found or unauthorized"));

    const clearsTheOldDefault = parseBoolean(isDefault) === true;

    // Only what the request actually carries is written. Sending every field
    // meant an edit that left one out blanked it, and isDefault was written as
    // false on every edit that did not mention it, so renaming an address
    // quietly made it the non-default one.
    const data: Record<string, unknown> = {};
    for (const field of ADDRESS_TEXT_FIELDS) {
      const value = req.body[field];
      if (value !== undefined && value !== null) {
        data[field] = field === "phone" ? normalizePhone(value) : value.trim();
      }
    }
    if (label !== undefined) data.label = label;
    // A form can send "true"/"false" as text. Only a real boolean used to be
    // written, so the string ran the clear-all above and then wrote nothing,
    // leaving the account with no default address at all.
    const wantsDefault = parseBoolean(isDefault);
    if (wantsDefault !== undefined) data.isDefault = wantsDefault;
    if (Object.keys(data).length === 0) {
      return next(new ValidationError("Nothing to update."));
    }

    // One transaction: clearing the old default and writing the new one are two
    // statements, and a failure between them would leave the account with no
    // default at all.
    const updated = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (clearsTheOldDefault) {
        // Keyed on the user for the same reason as the create above: an absent
        // value cannot be matched by a filter on true.
        await tx.address.updateMany({
          where: { userId },
          data: { isDefault: false },
        });
      }
      return tx.address.update({ where: { id: addressId }, data });
    });

    res.status(200).json({ success: true, address: updated });
  } catch (error) {
    return next(error);
  }
};

// delete user address
export const deleteUserAddress = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const addressId = pathParam(req, "addressId");
    if (!addressId) {
      return next(new ValidationError("Address ID is required"));
    }
    if (!/^[0-9a-fA-F]{24}$/.test(addressId)) {
      return next(new ValidationError("Invalid address ID format"));
    }
    const existingAddress = await prisma.address.findFirst({
      where: {
        id: addressId,
        userId,
      },
    });
    if (!existingAddress) {
      return next(new NotFoundError("Address not found or unauthorized"));
    }
    await prisma.address.delete({
      where: { id: addressId },
    });
    res.status(200).json({
      success: true,
      message: "Address deleted successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// get user addresses
export const getUserAddresses = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return next(new ValidationError("User not authenticated"));
    }
    const addresses = await prisma.address.findMany({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });
    res.status(200).json({
      success: true,
      addresses,
    });
  } catch (error) {
    return next(error);
  }
};

// set default user address
export const setDefaultUserAddress = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const addressId = pathParam(req, "addressId");
    if (!userId) {
      return next(new ValidationError("User not authenticated"));
    }
    if (!addressId) {
      return next(new ValidationError("Address ID is required"));
    }
    if (!/^[0-9a-fA-F]{24}$/.test(addressId)) {
      return next(new ValidationError("Invalid address ID format"));
    }
    const address = await prisma.address.findFirst({
      where: { id: addressId, userId },
    });
    if (!address) {
      return next(new NotFoundError("Address not found or unauthorized"));
    }
    // Keyed on the user, so an address whose value is absent is cleared too -
    // otherwise setting a new default left the old one reading as default. One
    // transaction, because a failure between the two writes leaves the account
    // with no default at all.
    await prisma.$transaction([
      prisma.address.updateMany({
        where: { userId },
        data: { isDefault: false },
      }),
      prisma.address.update({
        where: { id: addressId },
        data: { isDefault: true },
      }),
    ]);
    res.status(200).json({
      success: true,
      message: "Default address set successfully",
    });
  } catch (error) {
    return next(error);
  }
};
