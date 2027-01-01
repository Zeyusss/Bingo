"use client";
import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "apps/admin-ui/src/utils/adminStepUp";
import { Button, Input } from "packages/ui";

// How long a new payout destination waits before it can be paid, read and changed here.
//
// The hold is the defence against an account takeover that points the payout at another wallet: the
// money must not move before the seller notices. It landed as a column with a default and no door -
// nothing could change it - so this card is the door, beside the other platform money settings.
//
// **Three states, and the card has to tell them apart.** Nobody has set one and the five-day
// starting value is in force; somebody chose a figure; or the column holds a number the band
// refuses. A card that printed only the number would render the first as a five somebody had picked
// and the third as if the platform were following it. So each state is a sentence, and the band is
// printed with it - an operator shortening this hold is deciding how long a seller has to notice.
type HoldResponse = {
  holdDays: number;
  stored: boolean;
  neverSet: boolean;
  invalidStoredHold: number | null;
  defaultHoldDays: number;
  minHoldDays: number;
  maxHoldDays: number;
};

const days = (value: number) => `${value} ${value === 1 ? "day" : "days"}`;

export const PayoutDestinationHoldCard: React.FC = () => {
  const queryClient = useQueryClient();
  // The same fresh-session and recent-factor guards the commission rate carries: shortening this
  // hold is what makes a takeover pay out before the seller notices, so it is a money decision and
  // not a preference.
  const stepUp = useAdminStepUp();
  const { data, isLoading, error } = useQuery<HoldResponse>({
    queryKey: ["payout-destination-hold"],
    // No retry: `isLoading` is this card's first arm, and a retry keeps it true over a read that
    // has already failed - two cards disagreeing about whether anything was wrong is worse than
    // either answer.
    retry: 0,
    queryFn: async () => {
      const res = await axiosInstance.get("/admin/api/payout-destination-hold", {
        requestOptions: { quiet: true, retries: 0 },
      });
      return res.data;
    },
  });

  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (data && draft === "") setDraft(String(data.holdDays));
  }, [data, draft]);

  const save = useMutation({
    mutationFn: async (value: string) => {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.patch("/admin/api/payout-destination-hold", { holdDays: value }),
      );
      return res.data as HoldResponse;
    },
    onSuccess: (body) => {
      queryClient.setQueryData(["payout-destination-hold"], body);
      setDraft(String(body.holdDays));
    },
  });

  if (isLoading) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4 text-sm text-gray-500">
        Loading the payout destination hold...
      </div>
    );
  }

  // A read that answered nothing is not a hold of zero, and it is not a reason to take the page
  // down with it: the card says it could not read the setting and the rest of the page is
  // unaffected.
  if (!data) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4">
        <p className="text-sm font-medium text-gray-700">New payout destination hold</p>
        <p className="text-sm text-red-600">
          Could not read the payout destination hold
          {error ? `: ${(error as Error).message}` : "."}
        </p>
      </div>
    );
  }

  const state =
    data.invalidStoredHold != null
      ? `The stored hold (${days(data.invalidStoredHold)}) is not a figure this platform accepts, so the default ${days(data.defaultHoldDays)} is in force. Set it again.`
      : data.neverSet
        ? `Nobody has set this, so the default ${days(data.defaultHoldDays)} is in force. A new payout destination cannot be paid until that many calendar days have passed.`
        : `A new payout destination cannot be paid for ${days(data.holdDays)}, counted in calendar days in Cairo.`;
  // The scope, said once and beside the number: this is a condition on a destination when it is
  // added or changed, not a re-dating of the ones already waiting. An admin shortening the hold to
  // one day is making the most consequential choice the band allows, and they are told why the hold
  // exists at all - a takeover points the payout at another wallet and collects before the seller
  // notices - because a number with no reason beside it is a number people set to the minimum.
  const scope = "It applies to a destination added or changed from now on; one already on hold keeps the date it was given.";

  return (
    <div className="bg-white rounded-lg border border-gray-200 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="payout-destination-hold" className="block text-sm font-medium text-gray-700">
            New payout destination hold
          </label>
          <p className="text-xs text-gray-500" data-testid="payout-destination-hold-why">
            A takeover points the payout at another wallet and collects before the seller notices.
            This hold is the time they have to see it, so shortening it shortens that window.
          </p>
          <p className="text-xs text-gray-500" data-testid="payout-destination-hold-state">
            {state}
          </p>
          <p className="text-xs text-gray-500 mt-1" data-testid="payout-destination-hold-scope">
            {scope}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Input
            id="payout-destination-hold"
            type="number"
            min={data.minHoldDays}
            max={data.maxHoldDays}
            step="1"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="w-24"
          />
          <span className="text-sm text-gray-600">days</span>
          <Button
            onClick={() => save.mutate(draft)}
            disabled={save.isPending || draft.trim() === ""}
          >
            {save.isPending ? "Saving..." : "Save hold"}
          </Button>
        </div>
      </div>
      {error ? (
        <p className="mt-2 text-sm text-red-600">
          Could not read the payout destination hold: {(error as Error).message}
        </p>
      ) : null}
      {save.isError ? (
        <p className="mt-2 text-sm text-red-600">
          {(save.error as any)?.response?.data?.message ??
            `The hold was not saved. It has to be a whole number of days from ${data.minHoldDays} to ${data.maxHoldDays}.`}
        </p>
      ) : null}
      {save.isSuccess ? (
        // Not the state sentence again one line up, and not the scope clause either: that one is still
        // on screen in grey above this line, and repeating it takes a line off both widths for
        // nothing. This says only what the save did.
        <p className="mt-2 text-sm text-green-700">
          Saved. Destinations added or changed from now on wait {days(save.data.holdDays)}.
        </p>
      ) : null}
    </div>
  );
};
