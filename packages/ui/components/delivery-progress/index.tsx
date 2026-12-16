"use client";
import React from "react";
import { CheckCircle2, XCircle, HelpCircle } from "lucide-react";
import { DELIVERY_STEPS, type DeliveryProgress as Progress } from "@packages/utils/delivery-status";

// The delivery stepper, fed by an answer rather than an index.
//
// It used to take `statuses.indexOf(order.deliveryStatus)`, so a status outside
// the five steps answered -1 and drew five grey circles with nothing marked at
// all: a cancelled delivery, the one moment the page most needs to say
// something, said nothing (row 892). The three answers here are exhaustive, so
// there is no index left for a status to fall out of.
// `audience` decides one sentence only: the seller's page tells the seller to
// check the admin panel, and the admin's page cannot, because the reader is
// already there. Everything else is one component for both screens, so the two
// cannot describe the same delivery differently (row 1431).
export const DeliveryProgress = ({
  progress,
  audience = "seller",
}: {
  progress: Progress;
  audience?: "seller" | "admin";
}) => {
  if (progress.kind === "cancelled") {
    return (
      <div
        role="status"
        data-testid="delivery-cancelled"
        className="rounded-xl border border-red-200 bg-red-50 p-4 flex items-start gap-3"
      >
        <XCircle className="w-5 h-5 text-red-600 mt-0.5 shrink-0" />
        <div>
          <p className="font-semibold text-red-700 font-[Work Sans]">
            This delivery was cancelled
          </p>
          <p className="text-sm text-red-600 font-[Work Sans]">
            The order will not be delivered, so there is no step in progress.
          </p>
        </div>
      </div>
    );
  }

  if (progress.kind === "unrecognised") {
    return (
      <div
        role="status"
        data-testid="delivery-unrecognised"
        className="rounded-xl border border-amber-200 bg-amber-50 p-4 flex items-start gap-3"
      >
        <HelpCircle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
        <div>
          <p className="font-semibold text-amber-800 font-[Work Sans]">
            This order&apos;s delivery status is not one this page knows
          </p>
          <p className="text-sm text-amber-700 font-[Work Sans]">
            {audience === "admin"
              ? "Nothing here can tell you how far it has got."
              : "Nothing here can tell you how far it has got. Check the order in the admin panel before promising the buyer anything."}
          </p>
        </div>
      </div>
    );
  }

  const current = progress.index;
  return (
    // A list rather than a row of divs: the steps are a sequence, and `aria-current="step"` on a
    // listitem is announced with its position - "step 4 of 5" - where on a generic div it is only a
    // state with no set behind it. The connector between two steps is decoration, so it is hidden
    // from the reader rather than given a role it does not have.
    <div
      role="list"
      aria-label="Delivery progress"
      data-testid="delivery-stepper"
      className="flex flex-col sm:flex-row items-center gap-4 sm:gap-0 w-full"
    >
      {DELIVERY_STEPS.map((step, idx) => {
        const isDelivered = current === DELIVERY_STEPS.length - 1 && idx === current;
        const isActive = idx === current && !isDelivered;
        const isCompleted = idx < current || isDelivered;
        return (
          <React.Fragment key={step}>
            <div
              role="listitem"
              className="flex flex-col items-center flex-1"
              aria-current={idx === current ? "step" : undefined}
            >
              <div
                className={`w-10 h-10 flex items-center justify-center rounded-full border-2 transition-all duration-200 font-[Work Sans] font-semibold
                ${
                  isCompleted
                    ? "bg-green-600 border-green-600 text-white"
                    : isActive
                    ? "bg-orange-500 border-orange-500 text-white"
                    : "bg-gray-100 border-gray-300 text-gray-500"
                }`}
              >
                {isCompleted ? <CheckCircle2 className="w-5 h-5" /> : idx + 1}
              </div>
              <span
                className={`mt-2 text-xs font-semibold font-[Work Sans] text-center ${
                  isCompleted
                    ? "text-green-600"
                    : isActive
                    ? "text-orange-600"
                    : audience === "admin"
                    ? "text-gray-400"
                    : "text-gray-500"
                }`}
              >
                {step}
              </span>
            </div>
            {idx !== DELIVERY_STEPS.length - 1 && (
              <div
                aria-hidden="true"
                className={`hidden sm:block flex-1 h-2 mx-2 rounded-full transition-all duration-200
                ${
                  idx < current
                    ? "bg-green-500"
                    : idx === current
                    ? "bg-orange-400"
                    : "bg-gray-200"
                }`}
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
};

export default DeliveryProgress;
