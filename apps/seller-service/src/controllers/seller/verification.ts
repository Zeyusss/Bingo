import { formatDay } from "@packages/utils/date";
import { NextFunction, Response } from "express";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { imagekit } from "@packages/libs/imagekit";
import {
  deleteVerificationFile,
  signedVerificationUrl,
  VERIFICATION_FOLDER,
} from "@packages/libs/imagekit/verification";
import prisma from "@packages/libs/prisma";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";

// Get verification status
export const getVerificationStatus = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: {
        id: true,
        isVerified: true,
        verificationStatus: true,
        idFrontImage: true,
        idBackImage: true,
        personalImage: true,
        contractSignedImage: true,
        termsAccepted: true,
        termsAcceptedAt: true,
        verificationSubmittedAt: true,
        verificationReviewedAt: true,
        verificationNotes: true,
      },
    });

    if (!seller) {
      return next(new NotFoundError("Seller not found"));
    }

    // Signed at read time: the stored value is a private file's path, and the
    // link the seller gets expires.
    res.status(200).json({
      success: true,
      verification: {
        ...seller,
        idFrontImage: signedVerificationUrl(seller.idFrontImage),
        idBackImage: signedVerificationUrl(seller.idBackImage),
        personalImage: signedVerificationUrl(seller.personalImage),
        contractSignedImage: signedVerificationUrl(seller.contractSignedImage),
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Upload verification document
export const uploadVerificationDocument = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { documentType, imageData } = req.body;
    const sellerId = req.seller?.id;

    if (!documentType || !imageData) {
      return next(
        new ValidationError("Document type and image data are required")
      );
    }

    const validDocumentTypes = ["idFront", "idBack", "contract", "personal"];
    if (!validDocumentTypes.includes(documentType)) {
      return next(new ValidationError("Invalid document type"));
    }

    if (!isValidImageBase64(imageData)) {
      return res.status(400).json({
        success: false,
        message: "Invalid image file. Only JPEG, PNG, and WebP are allowed.",
      });
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: {
        verificationStatus: true,
        idFrontImage: true,
        idBackImage: true,
        personalImage: true,
        contractSignedImage: true,
        idFrontFileId: true,
        idBackFileId: true,
        personalFileId: true,
        contractFileId: true,
      },
    });
    if (!seller) {
      return next(new NotFoundError("Seller not found"));
    }

    // ID documents can only change while a verification is being put
    // together. Swapping them mid-review or after approval bypasses review.
    // A rejection is a decision the seller has to be able to answer: leaving
    // them stuck on "Rejected" with no way to re-upload made the only way back
    // a brand-new account.
    if (
      seller.verificationStatus !== "None" &&
      seller.verificationStatus !== "RequiresResubmission" &&
      seller.verificationStatus !== "Rejected"
    ) {
      return next(
        new ValidationError(
          "Documents can only be changed before submission, after a resubmission request, or after a rejection"
        )
      );
    }

    // An ID document is PII: it goes up private, so its plain URL answers 401
    // and only a signed link minted for a reviewer can read it.
    const uploadResponse = await imagekit.upload({
      file: imageData,
      fileName: `verification_${documentType}_${sellerId}_${Date.now()}`,
      folder: VERIFICATION_FOLDER,
      isPrivateFile: true,
    });

    // isPrivateFile is an ImageKit API parameter, not a typed option in this
    // SDK: if it is ever dropped or ignored the file stays public, the signed
    // URL still works and nothing looks wrong. The response says what the file
    // actually is, so check it before the row points at it. This matters most
    // for a PDF, which signed URLs do not cover the way they cover images.
    if (uploadResponse.isPrivateFile !== true) {
      // This is the one branch where the file really is public, so leaving it on
      // the CDN would leave a readable copy of a national ID behind nothing but
      // a log line. Remove it before answering, as the race path does.
      console.error(
        `ImageKit did not report the file as private for seller ${sellerId} (${documentType}); refusing to store it. fileId=${uploadResponse.fileId}`,
      );
      const removed = await deleteVerificationFile(uploadResponse.fileId);
      if (!removed) {
        console.error(
          `Could not delete the public ${documentType} document (${uploadResponse.fileId}) of seller ${sellerId}; it needs removing by hand.`,
        );
      }
      return next(
        new ValidationError(
          "The document could not be stored safely. Please try again.",
        ),
      );
    }

    const fieldByType: Record<string, { path: string; fileId: string }> = {
      idFront: { path: "idFrontImage", fileId: "idFrontFileId" },
      idBack: { path: "idBackImage", fileId: "idBackFileId" },
      contract: { path: "contractSignedImage", fileId: "contractFileId" },
      personal: { path: "personalImage", fileId: "personalFileId" },
    };
    const fields = fieldByType[documentType];
    const previousFileId = (seller as any)[fields.fileId] as string | null;

    // Conditional on the file this upload replaces still being the current
    // one: two uploads racing for the same document would otherwise both read
    // the same previous fileId and only the winner's row would survive, leaving
    // the loser's private file on the CDN with nothing pointing at it.
    // A seller row written before these fileId columns existed has the field
    // absent, not null, and Prisma on Mongo does not match null against an
    // absent field. The conditional update therefore matched nothing for
    // exactly the legacy sellers, and every upload of theirs was refused as a
    // lost race after its new file had already been deleted.
    const previousFileMatch = previousFileId
      ? { [fields.fileId]: previousFileId }
      : {
          OR: [
            { [fields.fileId]: null },
            { [fields.fileId]: { isSet: false } },
          ],
        };
    const updated = await prisma.sellers.updateMany({
      where: {
        id: sellerId,
        ...previousFileMatch,
      } as any,
      data: {
        [fields.path]: uploadResponse.filePath,
        [fields.fileId]: uploadResponse.fileId,
      } as any,
    });

    if (updated.count !== 1) {
      // Lost the race: this file is not the one the row points at, so take it
      // back out rather than leaving an orphan.
      await deleteVerificationFile(uploadResponse.fileId);
      return next(
        new ValidationError(
          "That document was updated by another request. Please try again.",
        ),
      );
    }

    // The document this one replaces stops existing, so a rejected attempt
    // cannot leave an earlier copy of a national ID live on the CDN.
    if (previousFileId && previousFileId !== uploadResponse.fileId) {
      const removed = await deleteVerificationFile(previousFileId);
      if (!removed) {
        console.error(
          `Could not delete the previous ${documentType} document (${previousFileId}) of seller ${sellerId}; it needs removing by hand.`,
        );
      }
    }

    // No URL in the response: the file is private, and a link belongs to a
    // reviewer who asked for it, not to the upload call.
    res.status(200).json({
      success: true,
      message: "Document uploaded successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// Accept terms and conditions
export const acceptTerms = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    const { confirmed } = req.body;

    if (!confirmed) {
      return next(new ValidationError("Terms confirmation is required"));
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
    });

    if (!seller) {
      return next(new NotFoundError("Seller not found"));
    }

    await prisma.sellers.update({
      where: { id: sellerId },
      data: {
        termsAccepted: true,
        termsAcceptedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message: "Terms and conditions accepted successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// Submit verification for review
export const submitVerification = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: {
        idFrontImage: true,
        idBackImage: true,
        personalImage: true,
        contractSignedImage: true,
        termsAccepted: true,
        verificationStatus: true,
      },
    });

    if (!seller) {
      return next(new NotFoundError("Seller not found"));
    }

    
    if (
      !seller.idFrontImage ||
      !seller.idBackImage ||
      !seller.personalImage ||
      !seller.contractSignedImage
    ) {
      return next(
        new ValidationError(
          "All verification documents (ID front, ID back, personal photo, and signed contract) must be uploaded before submission"
        )
      );
    }

    if (!seller.termsAccepted) {
      return next(
        new ValidationError(
          "You must accept the terms and conditions before submitting verification"
        )
      );
    }

    
    if (seller.verificationStatus === "Pending") {
      return next(
        new ValidationError("Verification already submitted and pending review")
      );
    }

    if (seller.verificationStatus === "Approved") {
      return next(new ValidationError("Verification already approved"));
    }

    
    if (
      seller.verificationStatus !== "None" &&
      seller.verificationStatus !== "RequiresResubmission" &&
      seller.verificationStatus !== "Rejected"
    ) {
      return next(
        new ValidationError(
          "Verification can only be submitted when status is None, RequiresResubmission, or Rejected"
        )
      );
    }

    await prisma.sellers.update({
      where: { id: sellerId },
      data: {
        verificationStatus: "Pending",
        verificationSubmittedAt: new Date(),
      },
    });

    res.status(200).json({
      success: true,
      message: "Verification submitted successfully for review",
    });
  } catch (error) {
    return next(error);
  }
};

// Download contract template
export const downloadContract = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    
    const contractContent = `
SELLER VERIFICATION CONTRACT

This contract serves as a verification document for seller identity on the Bingo-The-Awaken platform.

Seller Information:
- Email: ${req.seller?.email || "[EMAIL]"}
- Name: ${req.seller?.name || "[NAME]"}
- Country: ${req.seller?.country || "[COUNTRY]"}

By signing this document, I confirm that:
1. All information provided is accurate and truthful
2. I am authorized to sell products on this platform
3. I will comply with all platform terms and conditions
4. I understand that providing false information may result in account suspension

Signature: _____________________     Date: _____________________

Please sign this document, take a clear photo of the signed contract, and upload it as part of your verification process.

---
Bingo-The-Awaken Platform
Generated on: ${formatDay(new Date())}
    `;

    res.setHeader("Content-Type", "text/plain");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="seller_verification_contract.txt"'
    );
    res.status(200).send(contractContent);
  } catch (error) {
    return next(error);
  }
};
