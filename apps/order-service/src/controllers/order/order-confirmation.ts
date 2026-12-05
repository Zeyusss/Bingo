import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { logger } from "./shared";
import { pathParam } from "@packages/middleware/params";

// The confirmation sweep gives up after five failed attempts and marks the
// order notifyAbandonedAt. Before this, the only trace was a log line and an
// admin notification telling someone to "send it from the order page" when no
// such control existed. This is that control: it puts the order back in front
// of the sweep.
//
// It does not send from here. The sweep is the only sender, and its per-group
// claim is what keeps two sends from happening; a route that mailed inline
// would be a second sender with no claim. The admin gets "queued", and the next
// tick (at most two minutes) sends it.
export const resendOrderConfirmation = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const orderId = pathParam(req, "orderId");
    if (!/^[0-9a-fA-F]{24}$/.test(orderId)) {
      return res.status(404).json({ message: "Order not found." });
    }

    const order = await prisma.orders.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, notifiedAt: true, isDeleted: true },
    });
    if (!order || order.isDeleted) {
      return res.status(404).json({ message: "Order not found." });
    }
    if (order.notifiedAt) {
      // The one thing this must never do is mail a buyer a second time.
      return res.status(409).json({
        message: "The buyer has already been sent this order's confirmation.",
      });
    }
    if (["Cancelled", "abandoned", "pending_payment"].includes(order.status)) {
      return res.status(409).json({
        message: `This order is ${order.status}, so there is no confirmation to send.`,
      });
    }

    // Conditional on notifiedAt still being unset, so two admins clicking at
    // once queue one send, and a sweep that got there first wins.
    const queued = await prisma.orders.updateMany({
      where: { id: orderId, notifiedAt: null },
      data: {
        notifyPendingAt: new Date(),
        notifyAbandonedAt: null,
        notifyAttempts: 0,
        lastNotifyError: null,
        notifyLeaseUntil: null,
      },
    });
    if (queued.count !== 1) {
      return res.status(409).json({
        message: "The buyer has already been sent this order's confirmation.",
      });
    }

    logger.info(
      `[order-notify] Order ${orderId}: an admin asked for the confirmation again; queued for the next sweep.`,
    );
    return res.status(200).json({
      // Says what it does and no more: the sweep will try, five attempts, and
      // nothing on this page shows whether it landed. "Goes out within two
      // minutes" was a delivery promise nothing here can keep.
      message:
        "Queued. The next sweep, which runs every 2 minutes, will try to send it. This does not confirm it was delivered.",
      orderId,
    });
  } catch (error) {
    return next(error);
  }
};
