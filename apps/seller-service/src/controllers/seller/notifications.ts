import { NextFunction, Response } from "express";
import { NotFoundError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { pathParam } from "@packages/middleware/params";

// Get all notifications for seller with pagination and filtering
export const getSellerNotifications = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller.id;
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 10));
    const status = req.query.status as string;
    const search = req.query.search as string;

    const skip = (page - 1) * limit;

   
    const whereClause: any = {
      receiverId: sellerId,
    };

    if (status && status !== "all") {
      whereClause.status = status;
    }

    if (search) {
      const searchRx = escapeRegex(String(Array.isArray(search) ? search[0] : search));
      whereClause.OR = [
        { title: { contains: searchRx, mode: "insensitive" } },
        { message: { contains: searchRx, mode: "insensitive" } },
      ];
    }

   
    const [notifications, totalNotifications] = await Promise.all([
      prisma.notifications.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.notifications.count({ where: whereClause }),
    ]);

    
    const unreadCount = await prisma.notifications.count({
      where: {
        receiverId: sellerId,
        status: "Unread",
      },
    });

    const totalPages = Math.ceil(totalNotifications / limit);

    res.status(200).json({
      success: true,
      data: notifications,
      meta: {
        totalNotifications,
        unreadCount,
        readCount: totalNotifications - unreadCount,
        currentPage: page,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    });
  } catch (error) {
    console.error("Error fetching seller notifications:", error);
    return next(error);
  }
};

// Mark a single notification as read
export const markSellerNotificationAsRead = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller.id;
    const notificationId = pathParam(req, "notificationId");

    if (!/^[0-9a-fA-F]{24}$/.test(notificationId)) {
      return res.status(400).json({ status: "error", message: "Invalid notificationId format" });
    }

    const notification = await prisma.notifications.findFirst({
      where: {
        id: notificationId,
        receiverId: sellerId,
      },
    });

    if (!notification) {
      return next(new NotFoundError("Notification not found"));
    }

    await prisma.notifications.update({
      where: { id: notificationId },
      data: { status: "Read" },
    });

    res.status(200).json({
      success: true,
      message: "Notification marked as read",
    });
  } catch (error) {
    console.error("Error marking notification as read:", error);
    return next(error);
  }
};

// Mark all notifications as read for seller
export const markAllSellerNotificationsAsRead = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller.id;

    await prisma.notifications.updateMany({
      where: {
        receiverId: sellerId,
        status: "Unread",
      },
      data: { status: "Read" },
    });

    res.status(200).json({
      success: true,
      message: "All notifications marked as read",
    });
  } catch (error) {
    console.error("Error marking all notifications as read:", error);
    return next(error);
  }
};

// Delete a notification
export const deleteSellerNotification = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller.id;
    const notificationId = pathParam(req, "notificationId");

    if (!/^[0-9a-fA-F]{24}$/.test(notificationId)) {
      return res.status(400).json({ status: "error", message: "Invalid notificationId format" });
    }

    const notification = await prisma.notifications.findFirst({
      where: {
        id: notificationId,
        receiverId: sellerId,
      },
    });

    if (!notification) {
      return next(new NotFoundError("Notification not found"));
    }

    await prisma.notifications.delete({
      where: { id: notificationId },
    });

    res.status(200).json({
      success: true,
      message: "Notification deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting notification:", error);
    return next(error);
  }
};

// Bulk delete read notifications
export const bulkDeleteReadNotifications = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller.id;

    // Delete all read notifications for the seller
    const deletedNotifications = await prisma.notifications.deleteMany({
      where: {
        receiverId: sellerId,
        status: "Read",
      },
    });

    res.status(200).json({
      success: true,
      message: `${deletedNotifications.count} read notifications deleted successfully`,
      deletedCount: deletedNotifications.count,
    });
  } catch (error) {
    console.error("Error deleting read notifications:", error);
    return next(error);
  }
};

// Legacy function for backward compatibility
export const sellerNotifications = getSellerNotifications;
