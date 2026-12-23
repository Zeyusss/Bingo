"use client";
import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "apps/admin-ui/src/utils/adminStepUp";
import { Button, Input } from "packages/ui";

// The smallest withdrawal a seller may ask for, read and changed here.
//
// **Two states that must not look the same.** A minimum of zero is a decision - the platform has
// none, and a request for one piastre is the seller's to make - while no value at all means nobody
// has set one and the 100 EGP default is in force. A card that showed only the number would render
// those as "0" and as an empty box, and an admin who chose zero could not tell whether their
// decision had been saved or whether the default was about to be applied over it. So the card says
// which of the three states it is in, in words, above the field.
type MinimumResponse = {
  minimumMinor: number;
  stored: boolean;
  neverSet: boolean;
  noMinimum: boolean;
  invalidStoredMinimum: number | null;
  defaultMinimumMinor: number;
  maxMinimumMinor: number;
};

const asEgp = (minor: number) => `${(Math.round(minor) / 100).toFixed(2)} EGP`;

export const WithdrawalMinimumCard: React.FC = () => {
  const queryClient = useQueryClient();
  // The same fresh-session and recent-factor guards the commission rate carries: lowering a floor
  // to zero changes what every seller can ask for, so it is a money decision and not a preference.
  const stepUp = useAdminStepUp();
  const { data, isLoading, error } = useQuery<MinimumResponse>({
    queryKey: ["withdrawal-minimum"],
    // No retry, for the reason the commission card states (row 3862): `isLoading` is this card's
    // first arm and a retry keeps it true, so the console's default budget - until the breaker opens
    // or the budget runs out, five to eight seconds on the stack - showed "Loading the withdrawal
    // minimum..." over a read that had already failed, and on one frame that spinner sat beside a
    // card that had already printed its own failure. Two cards disagreeing about whether anything was
    // wrong is worse than either answer.
    retry: 0,
    queryFn: async () => {
      // Quiet: the card prints its own failure in place, for the same reason the commission
      // card does - the toast named no card and this one already says it.
      // Quiet, and no repeats from the request manager either, for the reason the commission card
      // states (row 3878): `retry: 0` removes the query layer's attempts and the manager keeps its
      // own count in this bag, so without the second zero the card still spun for five seconds.
      const res = await axiosInstance.get("/admin/api/withdrawal-minimum", {
        requestOptions: { quiet: true, retries: 0 },
      });
      return res.data;
    },
  });

  // Held in piastres, which is what the route stores, and the card prints EGP beside it.
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (data && draft === "") setDraft(String(data.minimumMinor));
  }, [data, draft]);

  const save = useMutation({
    mutationFn: async (value: string) => {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.patch("/admin/api/withdrawal-minimum", { minimumMinor: value }),
      );
      return res.data as MinimumResponse;
    },
    onSuccess: (body) => {
      queryClient.setQueryData(["withdrawal-minimum"], body);
      setDraft(String(body.minimumMinor));
    },
  });

  if (isLoading) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4 text-sm text-gray-500">
        Loading the withdrawal minimum...
      </div>
    );
  }

  // A read that answered nothing is not a minimum of zero, and it is not a reason to take the
  // payments page down with it: the card says it could not read the setting and the rest of the
  // page is unaffected. Three existing suites render this page with an interceptor-level mock that
  // answers the list and not this endpoint, and they found this arm by red on "Cannot read
  // properties of undefined" - a card that read that as a minimum of zero would also tell an admin
  // the platform has no floor when nobody knows what it has.
  if (!data) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4">
        <p className="text-sm font-medium text-gray-700">Smallest withdrawal</p>
        <p className="text-sm text-red-600">
          Could not read the withdrawal minimum
          {error ? `: ${(error as Error).message}` : "."}
        </p>
      </div>
    );
  }

  // The three states, in the words an admin needs to tell them apart. This is the part that a
  // single number cannot carry, and the reason the route sends `neverSet` and `noMinimum` at all.
  const state =
    data.invalidStoredMinimum != null
      ? `The stored minimum (${asEgp(data.invalidStoredMinimum)}) is not a figure this platform accepts, so the default ${asEgp(data.defaultMinimumMinor)} is in force. Set it again.`
      : data.noMinimum
        ? "No minimum: a seller may ask for any amount above zero. This is a setting you chose, not a value nobody has entered."
        : data.neverSet
          ? `Nobody has set this, so the default ${asEgp(data.defaultMinimumMinor)} is in force. Type 0 if the platform should have no minimum.`
          : `A seller cannot ask for less than ${asEgp(data.minimumMinor)}. It applies to every payout rail, including a manual bank transfer.`;

  return (
    <div className="bg-white rounded-lg border border-gray-200 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="withdrawal-minimum" className="block text-sm font-medium text-gray-700">
            Smallest withdrawal
          </label>
          <p className="text-xs text-gray-500" data-testid="withdrawal-minimum-state">
            {state}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Input
            id="withdrawal-minimum"
            type="number"
            min={0}
            max={data.maxMinimumMinor}
            step="1"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="w-32"
          />
          <span className="text-sm text-gray-600">piastres</span>
          <Button
            onClick={() => save.mutate(draft)}
            disabled={save.isPending || draft.trim() === ""}
          >
            {save.isPending ? "Saving..." : "Save minimum"}
          </Button>
        </div>
      </div>
      {error ? (
        <p className="mt-2 text-sm text-red-600">
          Could not read the withdrawal minimum: {(error as Error).message}
        </p>
      ) : null}
      {save.isError ? (
        <p className="mt-2 text-sm text-red-600">
          {(save.error as any)?.response?.data?.message ??
            "The minimum was not saved. It has to be a whole number of piastres from 0 up."}
        </p>
      ) : null}
      {save.isSuccess ? (
        <p className="mt-2 text-sm text-green-700">
          {save.data.noMinimum
            ? "Saved. There is no minimum now: a seller may ask for any amount above zero."
            : `Saved. A seller cannot ask for less than ${asEgp(save.data.minimumMinor)}.`}
        </p>
      ) : null}
    </div>
  );
};
