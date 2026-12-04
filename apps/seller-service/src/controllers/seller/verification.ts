import { NextFunction, Response } from "express";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { imagekit } from "@packages/libs/imagekit";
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

    res.status(200).json({
      success: true,
      verification: seller,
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
      select: { verificationStatus: true },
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

    const uploadResponse = await imagekit.upload({
      file: imageData,
      fileName: `verification_${documentType}_${sellerId}_${Date.now()}`,
      folder: "/seller_verification",
    });

    
    const updateData: any = {};
    switch (documentType) {
      case "idFront":
        updateData.idFrontImage = uploadResponse.url;
        break;
      case "idBack":
        updateData.idBackImage = uploadResponse.url;
        break;
      case "contract":
        updateData.contractSignedImage = uploadResponse.url;
        break;
      case "personal":
        updateData.personalImage = uploadResponse.url;
        break;
    }

    await prisma.sellers.update({
      where: { id: sellerId },
      data: updateData,
    });

    res.status(200).json({
      success: true,
      message: "Document uploaded successfully",
      imageUrl: uploadResponse.url,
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
Generated on: ${new Date().toLocaleDateString()}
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
