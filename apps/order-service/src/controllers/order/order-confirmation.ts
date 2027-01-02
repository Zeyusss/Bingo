import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { logger } from "./shared";
import { pathParam } from "@packages/middleware/params";
import { NO_CONFIRMATION_STATUSES, resendableWhere } from "../../utils/order-notify-filters";
import { orderHasLiveDispute } from "../../utils/live-dispute";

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
      select: {
        id: true,
        status: true,
        notifiedAt: true,
        refundStatus: true,
        notifyLeaseUntil: true,
        isDeleted: true,
      },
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
    // The sweep's due read leaves out an order with a refund on it, so queueing
    // one here would answer "queued" for a mail that is never sent. A refund
    // pending counts: the sweep will not mail it either.
    // The dispute half is read for the same reason the shipping guard reads it: a decision that has
    // committed to the dispute row while the order's column has not been written yet is money on its
    // way back, and a confirmation mail over it is a mail nobody can unsend.
    if (order.refundStatus != null || (await orderHasLiveDispute(prisma, orderId))) {
      return res.status(409).json({
        message: "This order was refunded, is being refunded, or is under a payment dispute, so there is no confirmation to send.",
      });
    }
    if (NO_CONFIRMATION_STATUSES.includes(order.status)) {
      return res.status(409).json({
        message: `This order is ${order.status}, so there is no confirmation to send.`,
      });
    }
    // A sweep may be sending this order right now. Its lease is the claim that
    // keeps two sends from happening, so this must not clear it underneath a
    // run that is mid-send.
    const now = new Date();
    if (order.notifyLeaseUntil && order.notifyLeaseUntil > now) {
      return res.status(409).json({
        message: "A sweep is sending this order's confirmation now, which can take up to three minutes. Try again after that.",
      });
    }

    // The sweep's own conditions for this order: nothing sent yet, no refund on
    // it, no live lease. Two admins clicking at once queue one send, a sweep
    // that got there first wins, and a cancel or refund landing between the read
    // and this write loses the write instead of queueing a mail nothing sends.
    const queued = await prisma.orders.updateMany({
      where: resendableWhere(orderId, now),
      data: {
        notifyPendingAt: now,
        notifyAbandonedAt: null,
        notifyAttempts: 0,
        lastNotifyError: null,
        notifyLeaseUntil: null,
      },
    });
    if (queued.count !== 1) {
      // Say why the write lost, instead of blaming the buyer's mail: the three
      // ways are a send that just landed, a sweep holding the lease, and an
      // order that changed under us.
      const fresh = await prisma.orders.findUnique({
        where: { id: orderId },
        select: { status: true, notifiedAt: true, refundStatus: true, notifyLeaseUntil: true },
      });
      if (fresh?.notifiedAt) {
        return res.status(409).json({
          message: "The buyer has already been sent this order's confirmation.",
        });
      }
      if (fresh?.refundStatus != null || (await orderHasLiveDispute(prisma, orderId))) {
        return res.status(409).json({
          message: "This order was refunded, is being refunded, or is under a payment dispute, so there is no confirmation to send.",
        });
      }
      if (fresh?.notifyLeaseUntil && fresh.notifyLeaseUntil > new Date()) {
        return res.status(409).json({
          message: "A sweep is sending this order's confirmation now, which can take up to three minutes. Try again after that.",
        });
      }
      if (fresh && NO_CONFIRMATION_STATUSES.includes(fresh.status)) {
        return res.status(409).json({
          message: `This order is ${fresh.status}, so there is no confirmation to send.`,
        });
      }
      // A null read means the order is gone (deleted, or removed between the
      // read and the write). Saying "the buyer was already sent it" would be a
      // guess about an order that no longer exists.
      return res.status(409).json({
        message: fresh
          ? "The buyer has already been sent this order's confirmation."
          : "This order is no longer there, so there is no confirmation to send.",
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
