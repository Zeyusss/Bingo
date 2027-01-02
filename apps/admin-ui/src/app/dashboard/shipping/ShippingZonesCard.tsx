"use client";
import React, { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "apps/admin-ui/src/utils/adminStepUp";
import { readStateIsWaiting, readStateOf } from "@packages/utils/query-read-state";
import { SHIPPING_ZONE_DEFAULT_RATES } from "@packages/utils/shipping-zones";
import {
  placeCovers,
  placeKeyOf,
  type ShippingPlace,
} from "@packages/utils/shipping-places";
import { Button, Input } from "packages/ui";

// Delivery, read and priced here.
//
// **The count is on the card, not behind a click.** A checkout refuses a destination it cannot price,
// so a zone with no rate is a wall a buyer hits and nobody sees. A count somebody has to ask for is a
// count nobody asks for, which is why this reads on load and leads with the number.
//
// **The list is the rule.** Zones are tried in the order they are shown and the FIRST one covering the
// address prices it, so the up and down buttons are not presentation: a narrow zone above a wide one
// is how an exception is expressed. The fallback zone answers an address no zone covers and sits last.
//
// **A rate is a flat figure or a share of the order.** Flat is a number of piastres and the screen
// types it in pounds; a percentage is a share of the order's goods after the coupon, stored in basis
// points and typed here as a percent. Both can carry a figure per item and a free-above threshold.
//
// **Unpriced and free are different states and must not look alike.** `null` is "nobody has decided",
// and it refuses orders. `0` is "we ship this zone free", and it is a decision. A card that rendered
// both as an empty box would let an admin believe they had priced a zone they had not.
type Rate = {
  name: string;
  rateType: "flat" | "percent";
  rateValue: number | null;
  perItemMinor: number | null;
  freeAboveMinor: number | null;
};
type Zone = {
  key: string;
  name: string;
  governorateIds: number[];
  /**
   * What the zone covers, as places. The admin service sends this beside the ids on every row, and it
   * is the field a zone authored with a country, a continent or a postcode is written with - the ids
   * are then empty, and a card that read only them said such a zone covered nothing.
   */
  locations?: ShippingPlace[] | null;
  position: number;
  isFallback: boolean;
  methodCount: number;
  priced: boolean;
  rate: Rate | null;
};
type Governorate = { id: number; name: string; nameAr: string };
type Pair = { from: number; to: number };
type Audit = {
  unpricedZoneCount: number;
  /** How many zone rows exist at all: zero is "nothing created yet", which is its own state. */
  zoneCount: number;
  hasFallback: boolean;
  zones: Zone[];
  governorates: Governorate[];
  unzonedGovernorates: Governorate[];
  missingPairs: Pair[];
  seededDefaultParcelsDays: number;
  overrides: Array<{ from: number; to: number; days: number; inTable: boolean }>;
  problems: string[];
};

const asEgp = (minor: number) => `${(Math.round(minor) / 100).toFixed(2)} EGP`;

/**
 * A governorate's name, or a sentence when this build has none.
 *
 * The pair rows used to print the carrier's ids, so a person could not tell which two places a
 * promise was being changed for. A name that is genuinely missing says so rather than falling back to
 * the number, because a number is the thing that read as meaningless.
 */
const governorateName = (governorates: Governorate[], id: number): string =>
  governorates.find((governorate) => governorate.id === id)?.name ??
  "a governorate this build has no name for";

/**
 * The places a zone covers, as names rather than a count.
 *
 * A count tells a person how many and not which, and the names were only reachable by opening the
 * editor - so the row said "8 governorates" and the answer to "which eight" was a click away. Six
 * names and a remainder is what fits on the line; the rest are in the editor, which is where a
 * change would be made anyway.
 */
/**
 * The places a zone covers, as this card reads them.
 *
 * The list the zone holds when it holds one - an EMPTY list included, because a zone with an empty
 * list covers nothing on purpose and reading the ids instead would price it for everything they name.
 * The carrier's ids are the fallback for a row written before zones carried places, which is the only
 * case they still answer.
 */
const zonePlaces = (zone: Zone): ShippingPlace[] => {
  if (Array.isArray(zone.locations)) return zone.locations;
  return zone.governorateIds.map((id) => ({ kind: "governorate" as const, code: String(id) }));
};

/**
 * A place's name, in words that are true about its kind.
 *
 * A zone can cover a governorate, a country, a continent or a postcode, and only the first of those
 * has a governorate's name. Printing a postcode as though it were a governorate, or a country as a
 * bare code, would be a row that reads as though the zone covered something it does not.
 */
const placeName = (place: ShippingPlace, governorates: Governorate[]): string => {
  switch (place.kind) {
    case "governorate": {
      const id = Number(place.code);
      return Number.isInteger(id) ? governorateName(governorates, id) : `governorate ${place.code}`;
    }
    case "country":
      return place.code === "EG" ? "Egypt" : `country ${place.code.toUpperCase()}`;
    case "continent":
      return place.code === "AF" ? "Africa" : `continent ${place.code.toUpperCase()}`;
    case "postcode":
      // A trailing star is a prefix and the only pattern there is, so it reads as what it matches
      // rather than as a code with a character in it.
      return place.code.endsWith("*")
        ? `postcodes starting ${place.code.slice(0, -1)}`
        : `postcode ${place.code}`;
  }
};

const coverageSentence = (zone: Zone, governorates: Governorate[]): string => {
  // The fallback has no places of its own by design, so "0 governorates" is the wrong sentence for
  // it: it is the arm that prices whatever nothing above covers.
  if (zone.isFallback) return "Prices every governorate no zone above covers";
  const places = zonePlaces(zone);
  if (places.length === 0) return "Covers no place";
  const names = places.map((place) => placeName(place, governorates));
  if (names.length <= 6) return names.join(", ");
  return `${names.slice(0, 6).join(", ")} +${names.length - 6} more`;
};

/**
 * The governorates this zone covers that a zone above it also covers, or null.
 *
 * The order is the rule: the first zone covering an address prices it, so a governorate listed in two
 * zones is priced by the higher one and the lower zone can never match it. That is silent by default -
 * the lower row looks exactly like a working one - so the row says which governorates it has lost and
 * to whom. Computed from the rows already loaded, so it costs no request.
 */
const shadowedSentence = (
  zone: Zone,
  zones: Zone[],
  governorates: Governorate[],
): string | null => {
  const index = zones.findIndex((entry) => entry.key === zone.key);
  if (index <= 0 || zone.isFallback) return null;
  // The FIRST zone above that covers a governorate is the one that prices it, so the map keeps the
  // earliest holder and never overwrites it: with three zones stacked on one governorate, the second
  // and third both lose it to the first, and a last-write-wins map named the zone directly above -
  // which prices nothing either.
  const places = zonePlaces(zone);
  // Keyed by place rather than by governorate id, and matched with the relation checkout prices by:
  // a zone above that covers Egypt covers every governorate below it, and a zone above that covers a
  // governorate covers nothing this zone holds unless this zone holds that governorate. Comparing ids
  // said the opposite - a country zone above shadowed nothing, and a governorate zone under it looked
  // like a zone that still prices.
  const taken = new Map<string, string>();
  for (const above of zones.slice(0, index)) {
    for (const held of zonePlaces(above)) {
      for (const named of places) {
        if (placeCovers(held, named) && !taken.has(placeKeyOf(named))) {
          taken.set(placeKeyOf(named), above.name);
        }
      }
    }
  }
  const lost = places.filter((place) => taken.has(placeKeyOf(place)));
  if (lost.length === 0) return null;
  const names = lost.map((place) => placeName(place, governorates));
  const listed =
    names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  const holders = [...new Set(lost.map((place) => taken.get(placeKeyOf(place)) as string))];
  return `${listed} ${names.length === 1 ? "is" : "are"} already priced by ${holders.join(" and ")} above, so this zone never prices ${names.length === 1 ? "it" : "them"}.`;
};

/**
 * Is this zone still charging the figure the deploy seeded?
 *
 * The deploy prices a fresh table from `SHIPPING_ZONE_DEFAULT_RATES` so the store can sell on day one.
 * Those figures are provisional - they are Bingo's platform rates, seeded so nothing is empty - and a
 * price that quietly goes live is a buyer charged a figure nobody chose. So the row says which rates are
 * still the seeded ones, and the mark clears itself the moment somebody sets a different figure.
 *
 * Compared by value rather than stamped on the row: a stamp would need a column and a migration for a
 * fact the figure itself already carries, and a rate that is still the seeded one IS the provisional
 * state, whichever way it got there.
 */
const isSeededDefault = (zone: Zone): boolean => {
  const seeded = SHIPPING_ZONE_DEFAULT_RATES[zone.key];
  if (!seeded || !zone.rate) return false;
  return (
    zone.rate.rateType === seeded.rateType &&
    zone.rate.rateValue === seeded.rateValue &&
    (zone.rate.perItemMinor ?? null) === seeded.perItemMinor &&
    (zone.rate.freeAboveMinor ?? null) === seeded.freeAboveMinor
  );
};

/** Two names at most, so the sentence stays a sentence however long the list is. */
const exampleGovernorates = (governorates: Governorate[]): string => {
  const names = governorates.slice(0, 2).map((governorate) => governorate.name);
  if (governorates.length <= 2) return names.join(" and ");
  return `${names.join(", ")} and ${governorates.length - 2} more`;
};

/** What a rate reads as, in the units an admin typed it in. */
const rateSentence = (rate: Rate | null): string => {
  if (!rate || typeof rate.rateValue !== "number") return "No rate set - orders to this zone are refused";
  const figure =
    rate.rateType === "percent"
      ? `${(rate.rateValue / 100).toFixed(2)}% of the order`
      : asEgp(rate.rateValue);
  const parts = [figure];
  if (typeof rate.perItemMinor === "number" && rate.perItemMinor > 0) {
    parts.push(`${asEgp(rate.perItemMinor)} per item`);
  }
  if (typeof rate.freeAboveMinor === "number" && rate.freeAboveMinor > 0) {
    parts.push(`free above ${asEgp(rate.freeAboveMinor)}`);
  }
  return parts.join(" + ");
};

/**
 * One zone's rate, in the two shapes a rate comes in.
 *
 * The figure is typed in the unit a person thinks in - pounds for a flat rate, percent for a share -
 * and converted once on save, because a screen that asked for basis points would be a screen an admin
 * gets wrong by a factor of a hundred.
 */
const RateEditor: React.FC<{ zone: Zone; onSaved: () => void }> = ({ zone, onSaved }) => {
  const stepUp = useAdminStepUp();
  const [type, setType] = useState<"flat" | "percent">(zone.rate?.rateType ?? "flat");
  const [value, setValue] = useState(
    typeof zone.rate?.rateValue === "number" ? (zone.rate.rateValue / 100).toFixed(2) : "",
  );
  const [perItem, setPerItem] = useState(
    typeof zone.rate?.perItemMinor === "number" && zone.rate.perItemMinor > 0
      ? (zone.rate.perItemMinor / 100).toFixed(2)
      : "",
  );
  const [freeAbove, setFreeAbove] = useState(
    typeof zone.rate?.freeAboveMinor === "number" && zone.rate.freeAboveMinor > 0
      ? (zone.rate.freeAboveMinor / 100).toFixed(2)
      : "",
  );
  // A blank box is `null`, which leaves the rate unset; "0" is a decision to ship it free. The route
  // reads the difference and this sends it as typed.
  const minor = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return Math.round(parsed * 100);
  };
  const save = useMutation({
    mutationFn: async () =>
      withStepUp(stepUp.ensure, () =>
        axiosInstance.patch(`/admin/api/shipping-zones/${zone.key}/rate`, {
          rateType: type,
          rateValue: minor(value),
          perItemMinor: minor(perItem),
          freeAboveMinor: minor(freeAbove),
        }),
      ),
    onSuccess: () => onSaved(),
  });

  return (
    <div className="mt-2 flex flex-wrap items-end gap-2">
      <label className="text-xs text-gray-400">
        Rate
        <select
          aria-label={`Rate type for ${zone.name}`}
          className="ml-1 rounded border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-white"
          value={type}
          onChange={(e) => setType(e.target.value === "percent" ? "percent" : "flat")}
        >
          <option value="flat">Flat amount</option>
          <option value="percent">Percentage of order</option>
        </select>
      </label>
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={type === "percent" ? "percent" : "EGP"}
        className="w-24"
        aria-label={`${type === "percent" ? "Percent" : "Amount"} for ${zone.name}`}
      />
      <Input
        value={perItem}
        onChange={(e) => setPerItem(e.target.value)}
        placeholder="per item"
        className="w-24"
        aria-label={`Per item amount for ${zone.name}`}
      />
      <Input
        value={freeAbove}
        onChange={(e) => setFreeAbove(e.target.value)}
        placeholder="free above"
        className="w-28"
        aria-label={`Free above amount for ${zone.name}`}
      />
      <Button onClick={() => save.mutate()} disabled={save.isPending}>
        {save.isPending ? "Saving" : "Save rate"}
      </Button>
      {save.isError && (
        <span className="text-xs text-red-300">
          {save.error instanceof Error && save.error.message
            ? save.error.message
            : "The rate was not saved. Try again."}
        </span>
      )}
    </div>
  );
};

/** The name, the coverage and the fallback flag, edited in place. */
const ZoneEditor: React.FC<{
  zone: Zone;
  governorates: Governorate[];
  onSaved: () => void;
  onCancel: () => void;
}> = ({ zone, governorates, onSaved, onCancel }) => {
  const stepUp = useAdminStepUp();
  const [name, setName] = useState(zone.name);
  const [covered, setCovered] = useState<number[]>(zone.governorateIds);
  const [isFallback, setIsFallback] = useState(zone.isFallback);
  const [filter, setFilter] = useState("");
  // The places this screen has no tick for. A zone authored with a country, a continent or a postcode
  // holds places the governorate grid cannot express, and a save that sent the ticked ids would
  // replace them with the ticked governorates - which is nothing, since none of them is ticked. So the
  // editor names those places and leaves coverage alone: the request carries no `governorateIds` at
  // all, and the route reads that as "coverage unchanged". Refusing to send beats guessing at a list
  // that would silently empty a zone.
  const unexpressible = zonePlaces(zone).filter((place) => place.kind !== "governorate");
  const coverageLocked = unexpressible.length > 0;
  const toggle = (id: number) =>
    setCovered((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  // A zone's own governorates are scattered among nineteen unticked ones in a grid of 27, so the
  // ticked ones come first and a filter narrows the rest by name, in either language. Nothing here
  // selects anything: an empty list still means the zone prices nothing.
  const needle = filter.trim().toLowerCase();
  const matching =
    needle === ""
      ? governorates
      : governorates.filter(
          (governorate) =>
            governorate.name.toLowerCase().includes(needle) ||
            governorate.nameAr.includes(needle),
        );
  const visible = [...matching].sort(
    (a, b) => Number(covered.includes(b.id)) - Number(covered.includes(a.id)),
  );
  const save = useMutation({
    mutationFn: async () =>
      withStepUp(stepUp.ensure, () =>
        axiosInstance.patch(`/admin/api/shipping-zones/${zone.key}`, {
          name: name.trim(),
          // Omitted, not empty: the route leaves coverage alone when the field is absent, so a zone
          // whose places this screen cannot tick keeps them through a rename or a fallback change.
          ...(coverageLocked ? {} : { governorateIds: covered }),
          isFallback,
        }),
      ),
    onSuccess: () => onSaved(),
  });

  return (
    <div className="mt-2 rounded border border-gray-800 p-3">
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        className="w-64"
        aria-label={`Name for ${zone.name}`}
      />
      <p className="mt-2 text-xs text-gray-400">
        The governorates this zone covers. A governorate in two zones is priced by whichever zone is
        higher in the list, so the ones this zone already has are shown first.
      </p>
      {coverageLocked && (
        <p className="mt-2 rounded border border-amber-700/50 bg-amber-900/20 p-2 text-xs text-amber-200">
          This zone covers {unexpressible.map((place) => placeName(place, governorates)).join(", ")},
          which this screen has no tick for. Saving here keeps that coverage and changes only the name
          and the fallback flag.
        </p>
      )}
      <Input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter by name"
        className="mt-2 w-64"
        aria-label={`Filter governorates for ${zone.name}`}
        disabled={coverageLocked}
      />
      {/* The count is a fact about the grid, and the grid is not what decides this zone's coverage
          while it holds places the grid cannot tick - so it says nothing rather than "0 of 27". */}
      {!coverageLocked && (
        <p className="mt-1 text-xs text-gray-400">
          {covered.length} of {governorates.length} ticked
          {needle === "" ? "" : ` - ${visible.length} shown`}
        </p>
      )}
      <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-3">
        {visible.map((governorate) => (
          <label key={governorate.id} className="flex items-center gap-2 text-xs text-gray-300">
            <input
              type="checkbox"
              checked={covered.includes(governorate.id)}
              onChange={() => toggle(governorate.id)}
              aria-label={`Cover ${governorate.name}`}
              disabled={coverageLocked}
            />
            {governorate.name}
          </label>
        ))}
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs text-gray-300">
        <input
          type="checkbox"
          checked={isFallback}
          onChange={(e) => setIsFallback(e.target.checked)}
          aria-label={`Make ${zone.name} the fallback zone`}
        />
        This is the fallback zone: it prices an address no other zone covers
      </label>
      <div className="mt-2 flex items-center gap-2">
        <Button onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? "Saving" : "Save zone"}
        </Button>
        <Button onClick={onCancel} disabled={save.isPending}>
          Cancel
        </Button>
        {save.isError && (
          <span className="text-xs text-red-300">
            {save.error instanceof Error && save.error.message
              ? save.error.message
              : "The zone was not saved. Try again."}
          </span>
        )}
      </div>
    </div>
  );
};

const ZoneRow: React.FC<{
  zone: Zone;
  /** The whole list, in order, because a shadowed governorate is one a zone above already covers. */
  zones: Zone[];
  governorates: Governorate[];
  first: boolean;
  last: boolean;
  onChanged: () => void;
}> = ({ zone, zones, governorates, first, last, onChanged }) => {
  const stepUp = useAdminStepUp();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const shadow = shadowedSentence(zone, zones, governorates);
  const move = useMutation({
    mutationFn: async (direction: "up" | "down") =>
      withStepUp(stepUp.ensure, () =>
        axiosInstance.patch(`/admin/api/shipping-zones/${zone.key}/position`, { direction }),
      ),
    onSuccess: () => onChanged(),
  });
  const remove = useMutation({
    mutationFn: async () =>
      withStepUp(stepUp.ensure, () => axiosInstance.delete(`/admin/api/shipping-zones/${zone.key}`)),
    onSuccess: () => onChanged(),
  });

  return (
    <div className="border-b border-gray-800 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm text-white">
            {zone.name}
            {zone.isFallback && (
              <span className="ml-2 rounded bg-gray-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-gray-300">
                fallback
              </span>
            )}
            {isSeededDefault(zone) && (
              <span className="ml-2 rounded bg-amber-900/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-amber-200">
                seeded default
              </span>
            )}
          </div>
          <div className="text-xs text-gray-400">
            {coverageSentence(zone, governorates)} · {rateSentence(zone.rate)}
            {zone.methodCount > 1 && ` · ${zone.methodCount} methods, the first is charged`}
          </div>
          {/* A zone whose governorates are all taken by a zone above can never match one, and until
              this line existed nothing said so: the row looked like a working zone. */}
          {shadow && <p className="mt-1 text-xs text-amber-300">{shadow}</p>}
          {isSeededDefault(zone) && (
            <p className="mt-1 text-xs text-amber-300">
              This is the figure the deploy seeded, not one anybody chose. It is what a buyer pays
              until you set the real price here.
            </p>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            onClick={() => move.mutate("up")}
            disabled={first || move.isPending}
            aria-label={`Move ${zone.name} up`}
          >
            Up
          </Button>
          <Button
            onClick={() => move.mutate("down")}
            disabled={last || move.isPending}
            aria-label={`Move ${zone.name} down`}
          >
            Down
          </Button>
          <Button onClick={() => setEditing((value) => !value)} aria-label={`Edit ${zone.name}`}>
            Edit
          </Button>
          {confirming ? (
            <Button
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
              aria-label={`Confirm deleting ${zone.name}`}
            >
              {remove.isPending ? "Deleting" : "Confirm delete"}
            </Button>
          ) : (
            <Button onClick={() => setConfirming(true)} aria-label={`Delete ${zone.name}`}>
              Delete
            </Button>
          )}
        </div>
      </div>
      {remove.isError && (
        <p className="mt-1 text-xs text-red-300">
          The zone was not deleted.{" "}
          {remove.error instanceof Error && remove.error.message
            ? remove.error.message
            : "The request did not answer."}
        </p>
      )}
      {editing && (
        <ZoneEditor
          zone={zone}
          governorates={governorates}
          onSaved={() => {
            setEditing(false);
            onChanged();
          }}
          onCancel={() => setEditing(false)}
        />
      )}
      <RateEditor zone={zone} onSaved={onChanged} />
    </div>
  );
};

/** A new zone: a name, what it covers, and whether it is the last resort. */
const AddZoneForm: React.FC<{ governorates: Governorate[]; onCreated: () => void }> = ({
  governorates,
  onCreated,
}) => {
  const stepUp = useAdminStepUp();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [covered, setCovered] = useState<number[]>([]);
  const [isFallback, setIsFallback] = useState(false);
  const toggle = (id: number) =>
    setCovered((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  const create = useMutation({
    mutationFn: async () =>
      withStepUp(stepUp.ensure, () =>
        axiosInstance.post("/admin/api/shipping-zones", {
          name: name.trim(),
          governorateIds: covered,
          isFallback,
        }),
      ),
    onSuccess: () => {
      setName("");
      setCovered([]);
      setIsFallback(false);
      setOpen(false);
      onCreated();
    },
  });

  if (!open) {
    return (
      <Button onClick={() => setOpen(true)} aria-label="Add a zone">
        Add a zone
      </Button>
    );
  }
  return (
    <div className="rounded border border-gray-800 p-3">
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Zone name, e.g. Cairo centre"
        className="w-64"
        aria-label="New zone name"
      />
      <p className="mt-2 text-xs text-gray-400">
        The new zone goes above the fallback. Move it up the list if it is narrower than a zone above it.
      </p>
      <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-3">
        {governorates.map((governorate) => (
          <label key={governorate.id} className="flex items-center gap-2 text-xs text-gray-300">
            <input
              type="checkbox"
              checked={covered.includes(governorate.id)}
              onChange={() => toggle(governorate.id)}
              aria-label={`Cover ${governorate.name} in the new zone`}
            />
            {governorate.name}
          </label>
        ))}
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs text-gray-300">
        <input
          type="checkbox"
          checked={isFallback}
          onChange={(e) => setIsFallback(e.target.checked)}
          aria-label="Make the new zone the fallback"
        />
        This is the fallback zone
      </label>
      <div className="mt-2 flex items-center gap-2">
        <Button onClick={() => create.mutate()} disabled={create.isPending || name.trim().length < 2}>
          {create.isPending ? "Creating" : "Create zone"}
        </Button>
        <Button onClick={() => setOpen(false)} disabled={create.isPending}>
          Cancel
        </Button>
        {create.isError && (
          <span className="text-xs text-red-300">
            {create.error instanceof Error && create.error.message
              ? create.error.message
              : "The zone was not created. Try again."}
          </span>
        )}
      </div>
    </div>
  );
};

/**
 * One directed pair's own promise, for the pairs the carrier publishes no time for.
 *
 * The figure these pairs fall back to is the seed - the one number in the table nobody chose - so
 * this is the control that lets a person replace it with a decision. A blank box removes the
 * override and puts the pair back on the carrier's figure, which is why the removal path sends
 * `null` rather than zero: zero days is not a promise, it is a missing value spelled as one.
 */
const OverrideRow: React.FC<{
  from: number;
  to: number;
  /** The two governorates by name: the pair is a place a person knows, not two ids. */
  fromName: string;
  toName: string;
  override?: { days: number };
  seeded: number;
  onSaved: () => void;
}> = ({ from, to, fromName, toName, override, seeded, onSaved }) => {
  const stepUp = useAdminStepUp();
  const [draft, setDraft] = useState(override ? String(override.days) : "");
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: async (value: string) =>
      withStepUp(stepUp.ensure, () =>
        axiosInstance.put(`/admin/api/shipping-pair-overrides`, {
          fromGovernorateId: from,
          toGovernorateId: to,
          days: value.trim() === "" ? null : value,
          // The route refuses a figure with no reason behind it: a number a person chose for one
          // direction is the kind of thing a later reader needs the why of.
          reason: reason.trim(),
        }),
      ),
    onSuccess: () => onSaved(),
  });
  const removing = draft.trim() === "";
  const saveable = removing || reason.trim().length >= 3;

  return (
    <li className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-800 py-2">
      <div className="text-xs text-gray-300">
        {fromName} to {toName}:{" "}
        {override ? `${override.days} days (set here)` : `${seeded} days (the seed)`}
      </div>
      <div className="flex items-center gap-2">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="days"
          className="w-20"
          aria-label={`Days from ${fromName} to ${toName}`}
        />
        <Input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="why"
          className="w-40"
          aria-label={`Why the promise from ${fromName} to ${toName} changes`}
        />
        <Button onClick={() => save.mutate(draft)} disabled={save.isPending || !saveable}>
          {save.isPending ? "Saving" : removing ? "Clear" : "Save"}
        </Button>
      </div>
    </li>
  );
};

// What the screen says about the table, in the states it can be in. The first one is the one that
// lied: with no rows at all the card printed "every zone has a price" above 27 governorates each
// saying a checkout to it cannot be priced - and both sentences cannot be true.
const headline = (table: Audit): string => {
  if (table.zoneCount === 0) {
    return "No zone rows yet, so every checkout is refused. Create the rows below, then set a rate for each zone.";
  }
  if (table.unpricedZoneCount > 0) {
    const zones = table.unpricedZoneCount === 1 ? "zone" : "zones";
    return `${table.unpricedZoneCount} ${zones} with no rate. A checkout to ${table.unpricedZoneCount === 1 ? "it" : "them"} is refused before anything is charged.`;
  }
  if (table.unzonedGovernorates.length > 0) {
    const places = table.unzonedGovernorates.length === 1 ? "governorate is" : "governorates are";
    return table.hasFallback
      ? `Every zone has a rate. ${table.unzonedGovernorates.length} ${places} in no zone, so ${table.unzonedGovernorates.length === 1 ? "it is" : "they are"} priced by the fallback zone.`
      : `Every zone has a rate, but ${table.unzonedGovernorates.length} ${places} in no zone, so a checkout there cannot be priced at all.`;
  }
  return "Every zone has a rate, so no destination is refused for want of one.";
};

export const ShippingZonesCard: React.FC = () => {
  const queryClient = useQueryClient();
  // The query object is kept rather than destructured: an empty list has to be able to say whether it
  // is empty or simply not read yet, and that is a fact about the read rather than about the array.
  const audit = useQuery<Audit>({
    queryKey: ["shipping-zone-audit"],
    // No retry: this card prints its own failure in place, and a retrying read keeps `isLoading`
    // true over a request that has already failed.
    retry: 0,
    queryFn: async () => {
      const res = await axiosInstance.get("/admin/api/shipping-zones/audit", {
        requestOptions: { quiet: true, retries: 0 },
      });
      return res.data;
    },
  });
  const { data, isLoading, error } = audit;
  // Empty in the guard's own sense: the read answered, and what it answered is that the table has no
  // rows at all, so there is nothing to price and everything to create.
  const readState = readStateOf(audit, (payload) => {
    const table = payload as Audit;
    return table.zoneCount === 0;
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["shipping-zone-audit"] });

  // The prompt is reached during render, like the rows that work, not from inside the mutation.
  // `useAdminStepUp` is `useContext`, and a hook called from a callback runs with no dispatcher: it
  // throws inside `mutationFn`, react-query swallows it because there is no onError, and the button
  // answers nothing at all - no request, no dialog, no error.
  const stepUp = useAdminStepUp();
  const seed = useMutation({
    mutationFn: async () =>
      withStepUp(stepUp.ensure, () => axiosInstance.post("/admin/api/shipping-zones/seed", {})),
    onSuccess: () => refresh(),
  });

  if (isLoading) return <div className="text-sm text-gray-400">Reading the delivery table...</div>;
  // A read that has not answered is not a failed one: saying the table could not be read would put a
  // fault in front of an administrator over a connection that is simply paused.
  if (!data && readStateIsWaiting(readState))
    return (
      <div className="text-sm text-gray-400">
        The delivery table has not been read yet. It will load when the connection is back.
      </div>
    );
  if (error || !data)
    return (
      <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">
        The delivery table could not be read. Nothing here is known to be priced.
      </div>
    );

  return (
    <div className="rounded border border-gray-800 bg-gray-950 p-5">
      <h2 className="text-lg font-semibold text-white">Delivery</h2>
      <p className="mt-1 text-sm text-gray-400">{headline(data)}</p>

      {data.problems.length > 0 && (
        <ul className="mt-3 space-y-1 rounded border border-amber-800 bg-amber-950/30 p-3 text-xs text-amber-200">
          {data.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}

      <div className="mt-4">
        {readState === "empty" && (
          <Button onClick={() => seed.mutate()} disabled={seed.isPending}>
            {seed.isPending ? "Creating zones" : "Create the zone rows"}
          </Button>
        )}
        {/* The failure half. The mutation had no onError and the card had no branch for it, so a
            refused or failed seed left the button reading "Create the zone rows" and nothing else -
            the administrator clicks again and learns nothing. */}
        {seed.isError && (
          <p className="mt-2 text-xs text-red-300">
            The zone rows were not created.{" "}
            {seed.error instanceof Error && seed.error.message
              ? seed.error.message
              : "The request did not answer."}{" "}
            Try again.
          </p>
        )}
        {/* Counted above the list, because a provisional price is the kind of thing that has to be
            visible without opening six rows - and because the number reaching zero is the evidence
            somebody has reviewed them. */}
        {data.zones.some((zone) => isSeededDefault(zone)) && (
          <p className="mt-3 text-xs text-amber-300">
            {data.zones.filter((zone) => isSeededDefault(zone)).length} of {data.zones.length} zones
            still charge the figure the deploy seeded. Those prices are provisional until somebody
            sets the real ones.
          </p>
        )}
        {data.zones.map((zone, index) => (
          <ZoneRow
            key={zone.key}
            zone={zone}
            zones={data.zones}
            governorates={data.governorates}
            first={index === 0}
            last={index === data.zones.length - 1}
            onChanged={refresh}
          />
        ))}
      </div>

      <div className="mt-4">
        <AddZoneForm governorates={data.governorates} onCreated={refresh} />
      </div>

      {/* One sentence and a count, not a line per governorate. On an untouched table this list is
          all 27 of them, and twenty-seven amber lines saying the same thing is a wall rather than a
          fact - the number is what a person acts on, and the names are there for whoever wants to
          check one. The empty state above already says every checkout is refused, so this block
          waits until there is a table to put a governorate into. */}
      {data.zoneCount > 0 && data.unzonedGovernorates.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-medium text-white">
            {data.unzonedGovernorates.length} governorate
            {data.unzonedGovernorates.length === 1 ? "" : "s"} in no zone
          </h3>
          <p className="text-xs text-gray-400">
            {data.hasFallback
              ? `A checkout to ${data.unzonedGovernorates.length === 1 ? "it is" : "them is"} priced by the fallback zone. Put ${data.unzonedGovernorates.length === 1 ? "it" : "them"} in a zone to price ${data.unzonedGovernorates.length === 1 ? "it" : "them"} on its own.`
              : `A checkout to ${data.unzonedGovernorates.length === 1 ? "it" : "them"} cannot be priced at all, so the order is refused. Put ${data.unzonedGovernorates.length === 1 ? "it" : "them"} in a zone, or mark one zone as the fallback.`}{" "}
            For example {exampleGovernorates(data.unzonedGovernorates)}.
          </p>
          <details className="mt-1">
            <summary className="cursor-pointer text-xs text-gray-400">
              Show all {data.unzonedGovernorates.length}
            </summary>
            <div className="mt-1 flex flex-wrap gap-2">
              {data.unzonedGovernorates.map((governorate) => (
                <span
                  key={governorate.id}
                  className="rounded bg-gray-800 px-2 py-1 text-xs text-gray-200"
                >
                  {governorate.name}
                </span>
              ))}
            </div>
          </details>
        </div>
      )}

      {/* A table with no missing pair printed "The 0 pairs the carrier publishes no time for" above an
          empty list - a sentence about nothing, on the state a healthy table is in. */}
      {data.missingPairs.length > 0 && (
      <div className="mt-4">
        <h3 className="text-sm font-medium text-white">
          The {data.missingPairs.length} pairs the carrier publishes no time for
        </h3>
        <p className="text-xs text-gray-400">
          These are the only pairs that fall back to {data.seededDefaultParcelsDays} days - the one
          figure in the system nobody chose. An override here replaces it for that direction.
        </p>
        <ul className="mt-1 space-y-1 text-xs text-gray-300">
          {data.missingPairs.map((pair) => (
            <OverrideRow
              key={`${pair.from}->${pair.to}`}
              from={pair.from}
              to={pair.to}
              fromName={governorateName(data.governorates, pair.from)}
              toName={governorateName(data.governorates, pair.to)}
              override={data.overrides.find((o) => o.from === pair.from && o.to === pair.to)}
              seeded={data.seededDefaultParcelsDays}
              onSaved={refresh}
            />
          ))}
        </ul>
      </div>
      )}
    </div>
  );
};
