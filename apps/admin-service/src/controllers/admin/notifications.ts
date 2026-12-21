import { Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";
import { NotFoundError, ValidationError } from "@packages/error-handler";
import { pathParam } from "@packages/middleware/params";

//get all notifications
export const getAllNotifications = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const status = req.query.status as string;
    const skip = (page - 1) * limit;

    // The reader's own rows, not the admin set's.
    //
    // The job writes one notice per admin, so a list scoped to `in: adminIds` showed every admin's
    // copy of the same notice - eleven rows for one text on the morning this was measured - and the
    // four actions below then let a reader mark or delete a copy that was not theirs. The buyer and
    // seller handlers in this file already answer this question by reader (`receiverId: req.user.id`);
    // this is the same question on the admin queue.
    //
    // #512 (`18260ba`) widened these writes to the admin set on purpose: a notice another admin's
    // action had put on the operator's list answered 403 when they clicked it. That was right while
    // the admin set held one member and wrong the moment it held two. This is that choice meeting a
    // set with more than one member, not a reversal of it: every row stays in the collection, one
    // per admin, and each reader now sees only their own.
    const whereClause: any = { receiverId: req.user.id };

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
      // The rows "Delete All Read" takes, counted the way the delete takes them: the reader's own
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
    // The reader's own row, because that is the row the list showed them. A row another admin's
    // action put on this reader's list cannot happen any more: the list is scoped to the reader, so
    // the row they clicked is theirs.
    //
    // 404, not 403, when nothing matched: a row that is not there and a row that belongs to another
    // admin are the same answer here, because both mean "this is not one of your notifications".
    //
    // One conditional write, so a row deleted between a read and this line
    // cannot be resurrected into "marked read".
    const marked = await prisma.notifications.updateMany({
      where: { id: notificationId, receiverId: req.user.id },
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
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const notificationId = pathParam(req, "notificationId");
    if (!/^[0-9a-fA-F]{24}$/.test(notificationId)) {
      return next(new ValidationError("Invalid notification ID format"));
    }

    // The reader's own row: deleting another admin's copy of a notice leaves them without one and
    // is not a thing this screen offers. Users delete their own through the handlers below.
    const result = await prisma.notifications.deleteMany({
      where: {
        id: notificationId,
        receiverId: req.user.id,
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
    // The rows this route marks are the rows the list shows, and the list shows the reader's own:
    // "mark all read" clears this reader's unread count and nobody else's. It used to clear the
    // whole admin set, which meant one admin's click marked every other admin's notices read.
    await prisma.notifications.updateMany({
      where: {
        receiverId: req.user.id,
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
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    // This reader's read rows, and only theirs: the button deletes the whole set rather than the
    // filtered page, so it took every admin's read copies and left the others without them.
    await prisma.notifications.deleteMany({
      where: {
        receiverId: req.user.id,
        status: "Read",
      },
    });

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
