"use client";
import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "apps/admin-ui/src/utils/adminStepUp";
import { Button, Input } from "packages/ui";

// The platform's commission on a card payment, read and changed here.
//
// The rate is a setting rather than a constant in the code, so the admin can
// change it without a deploy. What the card says about the change matters as
// much as the field: each order keeps the fee it was charged, so a new rate
// applies to the next charge and never rewrites an order already paid.
type RateResponse = {
  rate: number;
  stored: boolean;
  // The number in the row when it is not a rate this platform will charge, so
  // the card can say that instead of claiming nobody has set anything.
  invalidStoredRate: number | null;
  defaultRate: number;
  minRate: number;
  maxRate: number;
};

const asPercent = (rate: number) => `${Math.round(rate * 10000) / 100}%`;

export const CommissionRateCard: React.FC = () => {
  const queryClient = useQueryClient();
  // The server refuses this write without a code entered in the last fifteen minutes: one
  // request moves the multiplier every future payout is computed from, for every seller. The
  // prompt is asked for on the refusal and the same body is sent again once, which is what
  // withStepUp does - without it the card would show "not saved" and no field to enter a code.
  const stepUp = useAdminStepUp();
  const { data, isLoading, error } = useQuery<RateResponse>({
    queryKey: ["platform-fee-rate"],
    // No retry on this read (row 3862). The card's first arm is `isLoading`, and a retry keeps
    // `isLoading` true, so the console's default budget - three attempts, each waiting longer, until
    // the breaker opens or the budget runs out, five to eight seconds on the stack - held the card on
    // "Loading the commission rate..." while the read had already failed, and on one frame left it
    // spinning beside another card that had already printed its own failure. The failure sentence is
    // the truthful thing to print at once, and a person on a settings page can reload.
    retry: 0,
    queryFn: async () => {
      // Quiet: the card prints its own failure in place. A toast over a settings page of cards
      // could not say which read had failed, and this card already had.
      // Quiet, and no repeats from the request manager either: `retry: 0` above removes the query
      // layer's attempts, and the manager keeps its own count in this same bag. Row 3878 measured
      // what one zero alone buys - the card still spun for five seconds while the manager repeated
      // the read underneath it.
      const res = await axiosInstance.get("/admin/api/platform-fee-rate", {
        requestOptions: { quiet: true, retries: 0 },
      });
      return res.data;
    },
  });

  // Held in percent, because that is the number an admin thinks in; the server
  // stores the fraction.
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (data && draft === "") setDraft(String(Math.round(data.rate * 10000) / 100));
  }, [data, draft]);

  const save = useMutation({
    mutationFn: async (value: string) => {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.patch("/admin/api/platform-fee-rate", {
          rate: Number(value) / 100,
        }),
      );
      return res.data as RateResponse;
    },
    onSuccess: (body) => {
      queryClient.setQueryData(["platform-fee-rate"], body);
      setDraft(String(Math.round(body.rate * 10000) / 100));
    },
  });

  if (isLoading) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4 text-sm text-gray-500">
        Loading the commission rate...
      </div>
    );
  }

  // The band lives on the input as min/max, where nobody sees it until they trip
  // it: a person types 75, it looks plausible, and the first they hear of the
  // rule is the refusal after Save. Said here as well, and taken from the
  // server's own band so the sentence cannot drift from the check.
  const bandHint = `Between ${asPercent(data?.minRate ?? 0)} and ${asPercent(data?.maxRate ?? 0.5)}.`;

  return (
    <div className="bg-white rounded-lg border border-gray-200 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="commission-rate" className="block text-sm font-medium text-gray-700">
            Platform commission
          </label>
          <p className="text-xs text-gray-500">
            {data?.stored
              ? `Charged on what the order was worth before any coupon. ${bandHint}`
              : data?.invalidStoredRate != null
                ? `The stored rate (${asPercent(data.invalidStoredRate)}) is outside 0% to 50%, so the default ${asPercent(data.defaultRate)} is being charged. Set it again.`
                : `Nobody has set this yet, so the default ${asPercent(data?.defaultRate ?? 0)} is being charged. ${bandHint}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Input
            id="commission-rate"
            type="number"
            min={0}
            max={50}
            step="0.5"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="w-24"
          />
          <span className="text-sm text-gray-600">%</span>
          <Button
            onClick={() => save.mutate(draft)}
            disabled={save.isPending || draft.trim() === ""}
          >
            {save.isPending ? "Saving..." : "Save rate"}
          </Button>
        </div>
      </div>
      {error ? (
        <p className="mt-2 text-sm text-red-600">
          Could not read the commission rate: {(error as Error).message}
        </p>
      ) : null}
      {save.isError ? (
        <p className="mt-2 text-sm text-red-600">
          {(save.error as any)?.response?.data?.message ??
            "The rate was not saved. It has to be a number between 0% and 50%."}
        </p>
      ) : null}
      {save.isSuccess ? (
        <p className="mt-2 text-sm text-green-700">
          Saved. Orders placed from now on carry {asPercent(save.data.rate)}; orders
          already paid keep the fee they were charged.
        </p>
      ) : null}
    </div>
  );
};
