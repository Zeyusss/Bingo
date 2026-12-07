import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { signedVerificationUrl } from "@packages/libs/imagekit/verification";
import { auditAdminAction } from "../../utils/admin-audit";
import { ConflictError, ValidationError } from "@packages/error-handler";
import { sendEmail } from "@packages/mail";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { pathParam } from "@packages/middleware/params";
import { notDeletedRequired } from "@packages/libs/mongo/unset";

// The admin's review queue: sellers awaiting a decision (Pending) or awaiting a
// new submission (RequiresResubmission), who still exist and can be approved.
// A deleted seller is gone, and approving a blocked one is refused by
// reviewVerification, so neither belongs in the list or in its count (row 424).
// One definition for the page and the number it shows.
const queueExists = { isBlocked: false, ...notDeletedRequired };
const queueWhere = {
  ...queueExists,
  OR: [
    { verificationStatus: "Pending" },
    { verificationStatus: "RequiresResubmission" },
  ],
};

// Get pending verifications
export const getPendingVerifications = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const pageNum = Math.max(1, parseInt(req.query.page as string) || 1);
    const limitNum = Math.min(
      100,
      Math.max(1, parseInt(req.query.limit as string) || 10),
    );
    const skip = (pageNum - 1) * limitNum;

    const pendingVerifications = await prisma.sellers.findMany({
      where: queueWhere,
      select: {
        id: true,
        name: true,
        email: true,
        country: true,
        termsAccepted: true,
        termsAcceptedAt: true,
        verificationSubmittedAt: true,
        verificationStatus: true,
        shop: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        verificationSubmittedAt: "asc",
      },
      skip,
      take: limitNum,
    });

    const totalCount = await prisma.sellers.count({
      where: queueWhere,
    });

    // The queue holds two states under one heading; say how it splits so the
    // page does not call a seller who must resubmit "pending".
    const [pendingCount, resubmissionCount] = await Promise.all([
      prisma.sellers.count({
        where: { ...queueExists, verificationStatus: "Pending" },
      }),
      prisma.sellers.count({
        where: { ...queueExists, verificationStatus: "RequiresResubmission" },
      }),
    ]);

    res.status(200).json({
      success: true,
      verifications: pendingVerifications,
      counts: { pending: pendingCount, requiresResubmission: resubmissionCount },
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalCount / limitNum),
        totalCount,
        hasMore: skip + pendingVerifications.length < totalCount,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Get verification details for a specific seller
export const getVerificationDetails = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return next(new ValidationError("Invalid seller id format"));
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: {
        id: true,
        name: true,
        email: true,
        phone_number: true,
        country: true,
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
        createdAt: true,
        shop: {
          select: {
            id: true,
            name: true,
            address: true,
          },
        },
      },
    });

    if (!seller) {
      return res.status(404).json({
        success: false,
        message: "Seller not found",
      });
    }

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

// Review verification (approve/reject)
export const reviewVerification = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = pathParam(req, "sellerId");

    if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return next(new ValidationError("Invalid seller id format"));
    }
    const { action, notes } = req.body;
    const adminId = req.user?.id;

    if (
      !action ||
      !["approve", "reject", "require_resubmission"].includes(action)
    ) {
      return next(
        new ValidationError(
          "Invalid action. Must be 'approve', 'reject', or 'require_resubmission'",
        ),
      );
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: {
        id: true,
        verificationStatus: true,
        isBlocked: true,
        termsAccepted: true,
        name: true,
        email: true,
      },
    });

    if (!seller) {
      return res.status(404).json({
        success: false,
        message: "Seller not found",
      });
    }

    // A decision is not necessarily final. An approved seller found to be
    // fraudulent has to be revocable, and a rejection has to be reopenable
    // without asking the seller to build a new account. Only a seller who has
    // never submitted anything is out of scope here.
    if (seller.verificationStatus === "None") {
      return next(
        new ValidationError("This seller has not submitted a verification yet"),
      );
    }

    // Taking verification away from an approved seller is a serious action and
    // has to say why: the seller is told, the audit entry carries it, and the
    // next admin needs to know what happened. Nothing recorded it before.
    const isRevocation =
      seller.verificationStatus === "Approved" && action !== "approve";
    if (isRevocation && (!notes || !String(notes).trim())) {
      return next(
        new ValidationError(
          "A reason is required to revoke an approved seller's verification",
        ),
      );
    }

    // Approving sets isVerified, which is the badge buyers see. A blocked
    // seller cannot sell, so the badge must not come back on a shut account:
    // unblock first, then approve. Row 319.
    if (action === "approve" && seller.isBlocked) {
      return next(
        new ValidationError(
          "Cannot approve verification: this seller is blocked. Unblock the seller first.",
        ),
      );
    }

    if (action === "approve" && !seller.termsAccepted) {
      return next(
        new ValidationError(
          "Cannot approve verification: Seller has not accepted terms and conditions",
        ),
      );
    }

    let newStatus: "Approved" | "Rejected" | "RequiresResubmission";
    let isVerified = false;

    switch (action) {
      case "approve":
        newStatus = "Approved";
        isVerified = true;
        break;
      case "reject":
        newStatus = "Rejected";
        break;
      case "require_resubmission":
        newStatus = "RequiresResubmission";
        break;
      default:
        return next(
          new ValidationError(
            "Invalid action. Must be 'approve', 'reject', or 'require_resubmission'",
          ),
        );
    }

    // Row 360, the other side of the race: the decision is derived from the row
    // read above, and the guard that refuses to approve a blocked seller only
    // sees the state at that read. A block landing between the two would put the
    // buyers' badge on a shut account. The write is conditional on the fields it
    // was decided from, and a miss is refused rather than written.
    try {
      await prisma.sellers.update({
        where: {
          id: sellerId,
          isBlocked: seller.isBlocked,
          verificationStatus: seller.verificationStatus,
        },
        data: {
          verificationStatus: newStatus,
          isVerified,
          verificationReviewedAt: new Date(),
          verificationNotes: notes || null,
          adminReviewerId: adminId,
        },
      });
    } catch (error: any) {
      if (error?.code === "P2025") {
        return next(
          new ConflictError(
            "This seller changed while the review was in flight. Reload and try again.",
          ),
        );
      }
      throw error;
    }

    await auditAdminAction(
      req,
      action === "approve"
        ? "verification.approve"
        : action === "reject"
          ? "verification.reject"
          : "verification.require_resubmission",
      { type: "verification", id: sellerId, label: seller.email },
      { notes: notes || null },
    );

    // sendEmail reports a failed send as false instead of throwing, so an
    // unchecked call is a silent "the seller was never told". The decision is
    // saved either way; the failure is logged so it can be resent by hand.
    const notified = await sendEmail(
      seller.email,
      "Seller Verification Update",
      "seller-verification-result-mail",
      { name: seller.name, status: newStatus, notes: notes || "" },
    );
    if (!notified) {
      console.error(
        `Seller ${sellerId} verification was set to ${newStatus} but the result email to ${seller.email} was not sent.`,
      );
    }

    res.status(200).json({
      success: true,
      message: `Verification ${action}d successfully`,
      status: newStatus,
    });
  } catch (error) {
    return next(error);
  }
};

// Get verification statistics for admin dashboard
export const getVerificationStats = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const [
      totalSellers,
      pendingVerifications,
      approvedVerifications,
      rejectedVerifications,
      requiresResubmission,
      sellersWithTermsAccepted,
      sellersWithoutTerms,
    ] = await Promise.all([
      prisma.sellers.count(),

      prisma.sellers.count({
        where: { verificationStatus: "Pending" },
      }),

      prisma.sellers.count({
        where: { verificationStatus: "Approved" },
      }),

      prisma.sellers.count({
        where: { verificationStatus: "Rejected" },
      }),

      prisma.sellers.count({
        where: { verificationStatus: "RequiresResubmission" },
      }),

      prisma.sellers.count({
        where: { termsAccepted: true },
      }),

      prisma.sellers.count({
        where: { termsAccepted: false },
      }),
    ]);

    const verificationRate =
      totalSellers > 0 ? (approvedVerifications / totalSellers) * 100 : 0;
    const termsAcceptanceRate =
      totalSellers > 0 ? (sellersWithTermsAccepted / totalSellers) * 100 : 0;

    res.status(200).json({
      success: true,
      stats: {
        total: {
          sellers: totalSellers,
          pending: pendingVerifications,
          approved: approvedVerifications,
          rejected: rejectedVerifications,
          requiresResubmission: requiresResubmission,
        },
        terms: {
          accepted: sellersWithTermsAccepted,
          notAccepted: sellersWithoutTerms,
          acceptanceRate: Math.round(termsAcceptanceRate * 100) / 100,
        },
        rates: {
          verificationRate: Math.round(verificationRate * 100) / 100,
          termsAcceptanceRate: Math.round(termsAcceptanceRate * 100) / 100,
        },
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Get all verifications history (for admin dashboard with filtering)
export const getVerificationHistory = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { status, termsAccepted, search } = req.query;
    const pageNum = Math.max(1, parseInt(req.query.page as string) || 1);
    const limitNum = Math.min(
      100,
      Math.max(1, parseInt(req.query.limit as string) || 10),
    );
    const skip = (pageNum - 1) * limitNum;

    const whereClause: any = {};

    if (status && status !== "all") {
      whereClause.verificationStatus = status;
    }

    if (termsAccepted !== undefined) {
      whereClause.termsAccepted = termsAccepted === "true";
    }

    if (search) {
      const searchRx = escapeRegex(String(search));
      whereClause.OR = [
        { name: { contains: searchRx, mode: "insensitive" } },
        { email: { contains: searchRx, mode: "insensitive" } },
      ];
    }

    const [verifications, totalCount] = await Promise.all([
      prisma.sellers.findMany({
        where: whereClause,
        select: {
          id: true,
          name: true,
          email: true,
          country: true,
          verificationStatus: true,
          termsAccepted: true,
          termsAcceptedAt: true,
          verificationSubmittedAt: true,
          verificationReviewedAt: true,
          verificationNotes: true,
          isVerified: true,
          createdAt: true,
          shop: {
            select: {
              id: true,
              name: true,
            },
          },
        },
        orderBy: {
          verificationReviewedAt: "desc",
        },
        skip,
        take: limitNum,
      }),

      prisma.sellers.count({
        where: whereClause,
      }),
    ]);

    res.status(200).json({
      success: true,
      verifications,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalCount / limitNum),
        totalCount,
        hasMore: skip + verifications.length < totalCount,
      },
      filters: {
        status: status || "all",
        termsAccepted: termsAccepted || "all",
        search: search || "",
      },
    });
  } catch (error) {
    return next(error);
  }
};
