import { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { pathParam } from "@packages/middleware/params";

//get all notifications
export const getAllNotifications = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const status = req.query.status as string;
    const skip = (page - 1) * limit;

    const whereClause: any = {};

    const adminUsers = await prisma.users.findMany({
      where: { role: "admin" },
      select: { id: true },
    });

    const adminIds = adminUsers.map((admin) => admin.id);

    if (adminIds.length > 0) {
      whereClause.receiverId = { in: adminIds };
    } else {
      return res.status(200).json({
        success: true,
        data: [],
        meta: {
          totalNotifications: 0,
          currentPage: page,
          totalPages: 0,
          unreadCount: 0,
          readCount: 0,
        },
      });
    }

    if (typeof status === "string" && status && status !== "all") {
      whereClause.status = status;
    }

    const [notifications, totalNotifications, unreadCount, readCount] = await Promise.all([
      prisma.notifications.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        select: {
          id: true,
          title: true,
          message: true,
          status: true,
          redirect_link: true,
          createdAt: true,
          creatorId: true,
        },
      }),
      prisma.notifications.count({ where: whereClause }),
      prisma.notifications.count({
        where: {
          ...whereClause,
          status: "Unread",
        },
      }),
      // The rows "Delete All Read" takes, counted the way the delete takes them: every admin's
      // rows whose status is exactly "Read", and outside the list's own filters, because the
      // button deletes the whole set rather than the filtered page.
      //
      // Not `total - unread`. `notifications.status` is a plain String with a default and no
      // enum, so a row holding "Seen" is neither Read nor Unread: the difference of the two
      // counters would promise a number the delete does not take, and the confirmation would
      // state it. Two counts that agree because they are the same predicate is the only way
      // the sentence and the delete can be about the same rows.
      prisma.notifications.count({
        where: {
          receiverId: { in: adminIds },
          status: "Read",
        },
      }),
    ]);

    const totalPages = Math.ceil(totalNotifications / limit);

    res.status(200).json({
      success: true,
      data: notifications,
      meta: {
        totalNotifications,
        currentPage: page,
        totalPages,
        unreadCount,
        readCount,
      },
    });
  } catch (error) {
    console.error("Error fetching notifications:", error);
    return next(error);
  }
};

// Mark notification as read
export const markNotificationAsRead = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const notificationId = pathParam(req, "notificationId");
    if (!/^[0-9a-fA-F]{24}$/.test(notificationId)) {
      return next(new ValidationError("Invalid notification ID format"));
    }
    // The same rows the list shows: every admin's notifications. This used to
    // compare against `req.user.id`, so a row another admin's action put on the
    // operator's list answered 403 when they clicked it - while "mark all read"
    // (which clears the whole admin set) and the delete both accepted it.
    //
    // 404, not 403, when nothing matched: a row that is not there and a row the
    // operator may not touch are the same answer here, because both mean "this
    // is not one of your notifications" and the admin UI has just shown them a
    // list of their own.
    const adminUsers = await prisma.users.findMany({
      where: { role: "admin" },
      select: { id: true },
    });
    const adminIds = adminUsers.map((admin) => admin.id);

    // One conditional write, so a row deleted between a read and this line
    // cannot be resurrected into "marked read".
    const marked = await prisma.notifications.updateMany({
      where: { id: notificationId, receiverId: { in: adminIds } },
      data: { status: "Read" },
    });
    if (marked.count === 0) {
      return next(new NotFoundError("Notification not found"));
    }
    const notification = await prisma.notifications.findUnique({
      where: { id: notificationId },
    });
    res
      .status(200)
      .json({
        success: true,
        message: "Notification marked as read",
        notification,
      });
  } catch (error) {
    return next(error);
  }
};

// Delete notification (ADMIN ONLY)
export const deleteNotification = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const notificationId = pathParam(req, "notificationId");
    if (!/^[0-9a-fA-F]{24}$/.test(notificationId)) {
      return next(new ValidationError("Invalid notification ID format"));
    }

    // Admins manage admin notifications; users delete their own elsewhere
    const adminUsers = await prisma.users.findMany({
      where: { role: "admin" },
      select: { id: true },
    });
    const result = await prisma.notifications.deleteMany({
      where: {
        id: notificationId,
        receiverId: { in: adminUsers.map((admin) => admin.id) },
      },
    });
    if (result.count === 0) {
      return next(new NotFoundError("Notification not found"));
    }

    res.status(200).json({
      success: true,
      message: "Notification deleted successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// Mark all notifications as read (ADMIN ONLY)
export const markAllNotificationsAsRead = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    // The rows this route marks have to be the rows the list shows. The admin
    // list is every admin's notifications (getAllNotifications scopes to the
    // admin ids, and so do both deletes), because a notification is written for
    // one admin and the others still see it. This one scoped to `req.user.id`,
    // so "mark all read" cleared one admin's unread count while the list it was
    // pressed on kept showing the rest as unread.
    const adminUsers = await prisma.users.findMany({
      where: { role: "admin" },
      select: { id: true },
    });

    await prisma.notifications.updateMany({
      where: {
        receiverId: { in: adminUsers.map((admin) => admin.id) },
        status: "Unread",
      },
      data: { status: "Read" },
    });

    res.status(200).json({
      success: true,
      message: "All notifications marked as read",
    });
  } catch (error) {
    return next(error);
  }
};

// get all users notification
export const getUserNotifications = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const status = req.query.status as string;
    const skip = (page - 1) * limit;

    const whereClause: any = {
      receiverId: req.user.id,
    };

    if (typeof status === "string" && status && status !== "all") {
      whereClause.status = status;
    }

    const [notifications, totalNotifications, unreadCount, readCount] = await Promise.all([
      prisma.notifications.findMany({
        where: whereClause,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        select: {
          id: true,
          title: true,
          message: true,
          status: true,
          redirect_link: true,
          createdAt: true,
          creatorId: true,
        },
      }),
      prisma.notifications.count({ where: whereClause }),
      prisma.notifications.count({
        where: {
          receiverId: req.user.id,
          status: "Unread",
        },
      }),
      // The rows "Delete All Read" takes, counted the way the delete takes them: this user's rows
      // whose status is exactly "Read", and outside the list's own filters, because the button
      // deletes the whole set rather than the page or the filter the buyer is looking at.
      //
      // Not `totalNotifications - unreadCount`. `totalNotifications` counts the filtered list, so
      // with a status filter on it is not the delete's set at all; and `notifications.status` is a
      // plain String with no enum, so a row holding "Seen" is neither Read nor Unread and the
      // difference would promise a number the delete does not take. The buyer's confirmation states
      // this figure, so the count and the delete have to be the same predicate.
      prisma.notifications.count({
        where: {
          receiverId: req.user.id,
          status: "Read",
        },
      }),
    ]);

    const totalPages = Math.ceil(totalNotifications / limit);

    res.status(200).json({
      success: true,
      data: notifications,
      meta: {
        totalNotifications,
        currentPage: page,
        totalPages,
        unreadCount,
        readCount,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// Mark user notification as read
export const markUserNotificationAsRead = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = pathParam(req, "id");
    if (!/^[0-9a-fA-F]{24}$/.test(id)) {
      return next(new ValidationError("Invalid notification ID format"));
    }

    const result = await prisma.notifications.updateMany({
      where: {
        id: id,
        receiverId: req.user.id,
      },
      data: {
        status: "Read",
      },
    });
    if (result.count === 0) {
      return next(new NotFoundError("Notification not found"));
    }

    res.status(200).json({
      success: true,
      message: "Notification marked as read",
    });
  } catch (error) {
    return next(error);
  }
};

// Delete user notification
export const deleteUserNotification = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = pathParam(req, "id");
    if (!/^[0-9a-fA-F]{24}$/.test(id)) {
      return next(new ValidationError("Invalid notification ID format"));
    }

    const result = await prisma.notifications.deleteMany({
      where: {
        id: id,
        receiverId: req.user.id,
      },
    });
    if (result.count === 0) {
      return next(new NotFoundError("Notification not found"));
    }

    res.status(200).json({
      success: true,
      message: "Notification deleted",
    });
  } catch (error) {
    return next(error);
  }
};

// Mark all user notifications as read
export const markAllUserNotificationsAsRead = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    await prisma.notifications.updateMany({
      where: {
        receiverId: req.user.id,
        status: "Unread",
      },
      data: {
        status: "Read",
      },
    });

    res.status(200).json({
      success: true,
      message: "All notifications marked as read",
    });
  } catch (error) {
    return next(error);
  }
};

// Delete all read user notifications
export const deleteAllReadUserNotifications = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    await prisma.notifications.deleteMany({
      where: {
        receiverId: req.user.id,
        status: "Read",
      },
    });

    res.status(200).json({
      success: true,
      message: "All read notifications deleted",
    });
  } catch (error) {
    return next(error);
  }
};

// Delete all read admin notifications (ADMIN ONLY)
export const deleteAllReadAdminNotifications = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const adminUsers = await prisma.users.findMany({
      where: { role: "admin" },
      select: { id: true },
    });

    const adminIds = adminUsers.map((admin) => admin.id);

    if (adminIds.length > 0) {
      await prisma.notifications.deleteMany({
        where: {
          receiverId: { in: adminIds },
          status: "Read",
        },
      });
    }

    res.status(200).json({
      success: true,
      message: "All read admin notifications deleted",
    });
  } catch (error) {
    console.error("Error deleting read admin notifications:", error);
    return next(error);
  }
};

// SLIDER MANAGEMENT CONTROLLERS
