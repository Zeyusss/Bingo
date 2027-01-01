"use client";
import React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "apps/admin-ui/src/utils/adminStepUp";
import { formatMoment } from "@packages/utils/date";
import { Button } from "packages/ui";

// Whether sellers can ask for their money at all, read and changed here.
//
// **It used to be an environment variable**, and this card is what replaces it: a deploy's
// `WITHDRAWALS_OPEN`, read from one process's memory, with no record of who closed the door. The
// value now lives in the platform's own settings row and is read by the order service at the moment
// of each decision, so this press reaches the next request on every server without a restart.
//
// **Four states, and three of them are closed.** "Nobody has opened this yet" is not the same
// sentence as "an admin closed it", and a stored value the platform cannot read is not the same as
// either: an operator looking at a closed door has to be able to tell which one they are looking at,
// because the repair is different. The card says which, in words, above the buttons.
//
// Closing stops new requests only. What is already in the queue can still be decided and paid, and
// the queue's own banner says so - the card repeats it because this is the button that closes it.
type SwitchResponse = {
  open: boolean;
  state: "open" | "closed" | "never-set" | "unreadable";
  storedValue: string | null;
  lastFlip: {
    actorId: string | null;
    actorName: string | null;
    at: string;
    openTo: boolean;
  } | null;
  unchanged?: boolean;
  message?: string;
};

export const WithdrawalsOpenCard: React.FC = () => {
  const queryClient = useQueryClient();
  // The same fresh-session and recent-factor guards the commission rate and the withdrawal minimum
  // carry: opening this door lets every seller's money leave, and closing it stops them.
  const stepUp = useAdminStepUp();
  const { data, isLoading, error } = useQuery<SwitchResponse>({
    queryKey: ["withdrawals-open"],
    // No retry, for the reason the other two cards state: `isLoading` is this card's first arm, and a
    // retry keeps it true over a read that has already failed.
    retry: 0,
    queryFn: async () => {
      const res = await axiosInstance.get("/admin/api/withdrawals-open", {
        requestOptions: { quiet: true, retries: 0 },
      });
      return res.data as SwitchResponse;
    },
  });

  const save = useMutation({
    mutationFn: async (open: boolean) => {
      const res = await withStepUp(stepUp.ensure, () =>
        axiosInstance.patch("/admin/api/withdrawals-open", { open }),
      );
      return res.data as SwitchResponse;
    },
    onSuccess: (body) => {
      queryClient.setQueryData(["withdrawals-open"], body);
      // The queue's banner reads the same setting through its own route. Without this it would go on
      // saying the intake is open until the next refetch, which is the disagreement between a screen
      // and an endpoint that this whole switch exists to remove.
      void queryClient.invalidateQueries({ queryKey: ["admin-withdrawal-queue"] });
    },
  });

  if (isLoading) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4 text-sm text-gray-500">
        Loading the withdrawals switch...
      </div>
    );
  }

  // A read that answered nothing is not "closed" and is not a reason to take the queue down with it:
  // the card says it could not read the setting and the rest of the page is unaffected.
  if (!data) {
    return (
      <div className="bg-white rounded-lg border border-gray-200 p-4">
        <p className="text-sm font-medium text-gray-700">Withdrawals</p>
        <p className="text-sm text-red-600">
          Could not read whether withdrawals are open
          {error ? `: ${(error as Error).message}` : "."}
        </p>
      </div>
    );
  }

  const state =
    data.state === "open"
      ? "Open: a seller can ask for their money. Requests arrive in the queue below."
      : data.state === "closed"
        ? "Closed: no seller can send a new request. Requests already in the queue can still be decided and paid."
        : data.state === "never-set"
          ? "Nobody has opened withdrawals since this setting existed, so they are closed. Opening them is a decision, and this screen records who made it and when."
          : `The stored value (${data.storedValue ?? "unreadable"}) is not something this switch can read, so withdrawals are closed. Set it again below.`;

  const flip = data.lastFlip
    ? `Last changed ${formatMoment(data.lastFlip.at)} by ${
        data.lastFlip.actorName ?? data.lastFlip.actorId ?? "an account that no longer exists"
      }, to ${data.lastFlip.openTo ? "open" : "closed"}.`
    : "Nobody has changed it yet.";

  return (
    <div className="bg-white rounded-lg border border-gray-200 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="max-w-2xl">
          <p className="text-sm font-medium text-gray-700">Withdrawals</p>
          <p className="text-xs text-gray-500" data-testid="withdrawals-open-state">
            {state}
          </p>
          <p className="mt-1 text-xs text-gray-500" data-testid="withdrawals-open-last-flip">
            {flip}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            onClick={() => save.mutate(true)}
            disabled={save.isPending || data.state === "open"}
          >
            {save.isPending ? "Saving..." : "Open withdrawals"}
          </Button>
          <Button
            variant="outline"
            onClick={() => save.mutate(false)}
            disabled={save.isPending || data.state === "closed"}
          >
            Close withdrawals
          </Button>
        </div>
      </div>
      {save.isError ? (
        <p className="mt-2 text-sm text-red-600">
          {(save.error as any)?.response?.data?.message ??
            "The switch was not changed. Nothing about withdrawals is different."}
        </p>
      ) : null}
      {save.isSuccess ? (
        <p className="mt-2 text-sm text-green-700">
          {save.data.unchanged
            ? save.data.message
            : save.data.open
              ? "Saved. Withdrawals are open, and the change is recorded against your account."
              : "Saved. Withdrawals are closed, and the change is recorded against your account."}
        </p>
      ) : null}
    </div>
  );
};
