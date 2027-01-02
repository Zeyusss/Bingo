"use client";
// The shop's own delivery rates, and the switch between them and Bingo's.
//
// Two modes, one default. "Bingo's rates" is what every shop starts on: the platform's zone table
// prices this shop's parcels, so delivery costs the same from every shop and a buyer can compare.
// "My own rates" means the shop keeps its own zones - the same shape, the same governorates - and
// checkout charges them where they cover the address.
//
// What the screen has to say out loud, because it is the difference between competing and breaking the
// checkout: a shop's own table never leaves an address unpriced. An address none of its zones covers
// is priced at Bingo's rate, so a seller can be cheaper than the platform without ever making a
// destination unbuyable.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { withCsrfRetry } from "@packages/libs/auth/csrf-client";
import { refusalSentenceOf } from "apps/seller-ui/src/utils/refusal";

const serverUrl = process.env.NEXT_PUBLIC_SERVER_URL;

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
  position: number;
  isFallback: boolean;
  priced: boolean;
  rate: Rate | null;
};
type Governorate = { id: number; name: string; nameAr: string };
type Shipping = {
  mode: "platform" | "own";
  zones: Zone[];
  governorates: Governorate[];
  pricedZoneCount: number;
};

const asEgp = (minor: number) => `${(Math.round(minor) / 100).toFixed(2)} EGP`;

const governorateName = (governorates: Governorate[], id: number): string =>
  governorates.find((governorate) => governorate.id === id)?.name ??
  "a governorate with no name in this list";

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

/** The places a zone covers, by name: six then a remainder. */
const coverageSentence = (zone: Zone, governorates: Governorate[]): string => {
  if (zone.isFallback) return "Prices every address no zone above covers";
  if (zone.governorateIds.length === 0) return "Covers no governorate";
  const names = zone.governorateIds.map((id) => governorateName(governorates, id));
  if (names.length <= 6) return names.join(", ");
  return `${names.slice(0, 6).join(", ")} +${names.length - 6} more`;
};

/** The governorates this zone loses to a zone above it, or null. The first zone in order prices. */
const shadowedSentence = (zone: Zone, zones: Zone[], governorates: Governorate[]): string | null => {
  const index = zones.findIndex((entry) => entry.key === zone.key);
  if (index <= 0 || zone.isFallback) return null;
  const taken = new Map<number, string>();
  for (const above of zones.slice(0, index)) {
    for (const id of above.governorateIds) if (!taken.has(id)) taken.set(id, above.name);
  }
  const lost = zone.governorateIds.filter((id) => taken.has(id));
  if (lost.length === 0) return null;
  const names = lost.map((id) => governorateName(governorates, id));
  const listed =
    names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  const holders = [...new Set(lost.map((id) => taken.get(id) as string))];
  return `${listed} ${names.length === 1 ? "is" : "are"} already priced by ${holders.join(" and ")} above, so this zone never prices ${names.length === 1 ? "it" : "them"}.`;
};

const write = async (method: "post" | "patch" | "delete", path: string, body?: unknown) =>
  withCsrfRetry(
    (headers) =>
      axios.request({
        method,
        url: `${serverUrl}${path}`,
        data: body,
        withCredentials: true,
        headers,
      }),
    "seller",
  );

const ShippingSettingsPage = () => {
  const [data, setData] = useState<Shipping | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await axios.get(`${serverUrl}/seller/api/shipping`, { withCredentials: true });
      setData(res.data ?? null);
    } catch (err: any) {
      setError(refusalSentenceOf(err, "Could not read your delivery rates. Try again in a moment."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (action: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (err: any) {
      setError(refusalSentenceOf(err, fallback));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <p className="p-6 text-sm text-gray-600">Reading your delivery rates...</p>;
  if (error && !data)
    return <p className="m-6 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">{error}</p>;
  if (!data) return null;

  return (
    <div className="w-full p-6">
      <h1 className="text-2xl font-semibold text-gray-900 mb-2">Delivery</h1>
      <p className="text-sm text-gray-600 mb-6">
        Your shop can price delivery with Bingo&apos;s rates, or with its own. Bingo&apos;s rates are
        the default: the same prices for every shop, so a buyer can compare.
      </p>

      {error && (
        <p className="mb-4 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">{error}</p>
      )}

      <div className="rounded border border-gray-200 p-4">
        <p className="text-sm font-medium text-gray-900">Who prices delivery for this shop</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy || data.mode === "platform"}
            onClick={() =>
              run(() => write("patch", "/seller/api/shipping/mode", { mode: "platform" }), "Could not switch to Bingo's rates.")
            }
            aria-label="Use Bingo's rates"
            className={`rounded border px-3 py-2 text-sm ${
              data.mode === "platform"
                ? "border-blue-600 bg-blue-50 text-blue-800"
                : "border-gray-300 text-gray-700"
            }`}
          >
            Bingo&apos;s rates
          </button>
          <button
            type="button"
            disabled={busy || data.mode === "own"}
            onClick={() =>
              run(() => write("patch", "/seller/api/shipping/mode", { mode: "own" }), "Could not switch to your own rates.")
            }
            aria-label="Use my own rates"
            className={`rounded border px-3 py-2 text-sm ${
              data.mode === "own"
                ? "border-blue-600 bg-blue-50 text-blue-800"
                : "border-gray-300 text-gray-700"
            }`}
          >
            My own rates
          </button>
        </div>
        <p className="mt-2 text-xs text-gray-600">
          {data.mode === "own"
            ? "Your own zones price the addresses they cover. An address none of them covers is priced at Bingo's rate, so nothing ever goes unpriced - and you can be cheaper than Bingo without breaking a checkout."
            : "Bingo's rates price every address for this shop. Switch to your own to set your own zones and prices; Bingo's rates stay the fallback for anything you do not cover."}
        </p>
      </div>

      {data.mode === "own" && (
        <div className="mt-6">
          <p className="text-sm text-gray-700">
            {data.zones.length === 0
              ? "No zones of your own yet, so Bingo's rates price every address. Add one below to start."
              : `${data.zones.length} zone${data.zones.length === 1 ? "" : "s"}, ${data.zones.length - data.pricedZoneCount} with no rate. A zone with no rate refuses orders to it.`}
          </p>
          {data.zones.map((zone, index) => (
            <ZoneRow
              key={zone.key}
              zone={zone}
              zones={data.zones}
              governorates={data.governorates}
              first={index === 0}
              last={index === data.zones.length - 1}
              busy={busy}
              onChanged={load}
              run={run}
            />
          ))}
          <AddZone governorates={data.governorates} busy={busy} run={run} />
        </div>
      )}
    </div>
  );
};

const ZoneRow: React.FC<{
  zone: Zone;
  zones: Zone[];
  governorates: Governorate[];
  first: boolean;
  last: boolean;
  busy: boolean;
  onChanged: () => void;
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>;
}> = ({ zone, zones, governorates, first, last, busy, run }) => {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const shadow = shadowedSentence(zone, zones, governorates);

  return (
    <div className="mt-4 border-t border-gray-200 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-gray-900">
            {zone.name}
            {zone.isFallback && (
              <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-gray-600">
                fallback
              </span>
            )}
          </p>
          <p className="text-xs text-gray-600">
            {coverageSentence(zone, governorates)} · {rateSentence(zone.rate)}
          </p>
          {shadow && <p className="mt-1 text-xs text-amber-700">{shadow}</p>}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy || first}
            onClick={() => run(() => write("patch", `/seller/api/shipping/zones/${zone.key}/position`, { direction: "up" }), "Could not move the zone.")}
            aria-label={`Move ${zone.name} up`}
            className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700"
          >
            Up
          </button>
          <button
            type="button"
            disabled={busy || last}
            onClick={() => run(() => write("patch", `/seller/api/shipping/zones/${zone.key}/position`, { direction: "down" }), "Could not move the zone.")}
            aria-label={`Move ${zone.name} down`}
            className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700"
          >
            Down
          </button>
          <button
            type="button"
            onClick={() => setEditing((value) => !value)}
            aria-label={`Edit ${zone.name}`}
            className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700"
          >
            Edit
          </button>
          {confirming ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => run(() => write("delete", `/seller/api/shipping/zones/${zone.key}`), "Could not delete the zone.")}
              aria-label={`Confirm deleting ${zone.name}`}
              className="rounded border border-red-300 px-2 py-1 text-xs text-red-700"
            >
              Confirm delete
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              aria-label={`Delete ${zone.name}`}
              className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700"
            >
              Delete
            </button>
          )}
        </div>
      </div>

      {editing && (
        <ZoneEditor zone={zone} governorates={governorates} busy={busy} run={run} onDone={() => setEditing(false)} />
      )}
      <RateEditor zone={zone} busy={busy} run={run} />
    </div>
  );
};

const ZoneEditor: React.FC<{
  zone: Zone;
  governorates: Governorate[];
  busy: boolean;
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>;
  onDone: () => void;
}> = ({ zone, governorates, busy, run, onDone }) => {
  const [name, setName] = useState(zone.name);
  const [covered, setCovered] = useState<number[]>(zone.governorateIds);
  const [isFallback, setIsFallback] = useState(zone.isFallback);
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const matching =
    needle === ""
      ? governorates
      : governorates.filter(
          (governorate) =>
            governorate.name.toLowerCase().includes(needle) || governorate.nameAr.includes(needle),
        );
  // The zone's own governorates first: in a grid of 27 they are otherwise scattered among nineteen
  // unticked ones. Nothing here selects anything - an empty list still means the zone prices nothing.
  const visible = [...matching].sort(
    (a, b) => Number(covered.includes(b.id)) - Number(covered.includes(a.id)),
  );

  return (
    <div className="mt-2 rounded border border-gray-200 p-3">
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        aria-label={`Name for ${zone.name}`}
        className="w-64 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <p className="mt-2 text-xs text-gray-600">
        The governorates this zone covers. A governorate in two zones is priced by whichever zone is
        higher in the list, so the ones you already have are shown first.
      </p>
      <input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter by name"
        aria-label={`Filter governorates for ${zone.name}`}
        className="mt-2 w-64 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <p className="mt-1 text-xs text-gray-600">
        {covered.length} of {governorates.length} ticked{needle === "" ? "" : ` - ${visible.length} shown`}
      </p>
      <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-3">
        {visible.map((governorate) => (
          <label key={governorate.id} className="flex items-center gap-2 text-xs text-gray-700">
            <input
              type="checkbox"
              checked={covered.includes(governorate.id)}
              onChange={() =>
                setCovered((current) =>
                  current.includes(governorate.id)
                    ? current.filter((entry) => entry !== governorate.id)
                    : [...current, governorate.id],
                )
              }
              aria-label={`Cover ${governorate.name}`}
            />
            {governorate.name}
          </label>
        ))}
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs text-gray-700">
        <input
          type="checkbox"
          checked={isFallback}
          onChange={(e) => setIsFallback(e.target.checked)}
          aria-label={`Make ${zone.name} the fallback zone`}
        />
        This is my fallback zone: it prices an address no other zone of mine covers
      </label>
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          disabled={busy || name.trim().length < 2}
          onClick={async () => {
            await run(
              () =>
                write("patch", `/seller/api/shipping/zones/${zone.key}`, {
                  name: name.trim(),
                  governorateIds: covered,
                  isFallback,
                }),
              "Could not save the zone.",
            );
            onDone();
          }}
          className="rounded bg-blue-600 px-3 py-1 text-sm text-white"
        >
          Save zone
        </button>
        <button type="button" onClick={onDone} className="rounded border border-gray-300 px-3 py-1 text-sm text-gray-700">
          Cancel
        </button>
      </div>
    </div>
  );
};

const RateEditor: React.FC<{
  zone: Zone;
  busy: boolean;
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>;
}> = ({ zone, busy, run }) => {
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
  // A blank box is "no rate", which refuses orders to the zone; 0 is a decision to ship it free.
  const minor = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return Math.round(parsed * 100);
  };
  return (
    <div className="mt-2 flex flex-wrap items-end gap-2">
      <label className="text-xs text-gray-600">
        Rate
        <select
          aria-label={`Rate type for ${zone.name}`}
          value={type}
          onChange={(e) => setType(e.target.value === "percent" ? "percent" : "flat")}
          className="ml-1 rounded border border-gray-300 px-2 py-1 text-xs"
        >
          <option value="flat">Flat amount</option>
          <option value="percent">Percentage of order</option>
        </select>
      </label>
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={type === "percent" ? "percent" : "EGP"}
        aria-label={`${type === "percent" ? "Percent" : "Amount"} for ${zone.name}`}
        className="w-24 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <input
        value={perItem}
        onChange={(e) => setPerItem(e.target.value)}
        placeholder="per item"
        aria-label={`Per item amount for ${zone.name}`}
        className="w-24 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <input
        value={freeAbove}
        onChange={(e) => setFreeAbove(e.target.value)}
        placeholder="free above"
        aria-label={`Free above amount for ${zone.name}`}
        className="w-28 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          run(
            () =>
              write("patch", `/seller/api/shipping/zones/${zone.key}/rate`, {
                rateType: type,
                rateValue: minor(value),
                perItemMinor: minor(perItem),
                freeAboveMinor: minor(freeAbove),
              }),
            "Could not save the rate.",
          )
        }
        className="rounded bg-blue-600 px-3 py-1 text-sm text-white"
      >
        Save rate
      </button>
    </div>
  );
};

const AddZone: React.FC<{
  governorates: Governorate[];
  busy: boolean;
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>;
}> = ({ governorates, busy, run }) => {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [covered, setCovered] = useState<number[]>([]);
  const [isFallback, setIsFallback] = useState(false);
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const matching =
    needle === ""
      ? governorates
      : governorates.filter(
          (governorate) =>
            governorate.name.toLowerCase().includes(needle) || governorate.nameAr.includes(needle),
        );
  const visible = [...matching].sort(
    (a, b) => Number(covered.includes(b.id)) - Number(covered.includes(a.id)),
  );

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Add a zone"
        className="mt-4 rounded border border-gray-300 px-3 py-2 text-sm text-gray-700"
      >
        Add a zone
      </button>
    );
  }
  return (
    <div className="mt-4 rounded border border-gray-200 p-3">
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Zone name, e.g. Cairo centre"
        aria-label="New zone name"
        className="w-64 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <p className="mt-2 text-xs text-gray-600">
        The new zone goes above your fallback. Move it up if it is narrower than a zone above it.
      </p>
      <input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter by name"
        aria-label="Filter governorates for the new zone"
        className="mt-2 w-64 rounded border border-gray-300 px-2 py-1 text-sm"
      />
      <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-3">
        {visible.map((governorate) => (
          <label key={governorate.id} className="flex items-center gap-2 text-xs text-gray-700">
            <input
              type="checkbox"
              checked={covered.includes(governorate.id)}
              onChange={() =>
                setCovered((current) =>
                  current.includes(governorate.id)
                    ? current.filter((entry) => entry !== governorate.id)
                    : [...current, governorate.id],
                )
              }
              aria-label={`Cover ${governorate.name} in the new zone`}
            />
            {governorate.name}
          </label>
        ))}
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs text-gray-700">
        <input
          type="checkbox"
          checked={isFallback}
          onChange={(e) => setIsFallback(e.target.checked)}
          aria-label="Make the new zone my fallback"
        />
        This is my fallback zone
      </label>
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          disabled={busy || name.trim().length < 2}
          onClick={async () => {
            await run(
              () =>
                write("post", "/seller/api/shipping/zones", {
                  name: name.trim(),
                  governorateIds: covered,
                  isFallback,
                }),
              "Could not create the zone.",
            );
            setName("");
            setCovered([]);
            setIsFallback(false);
            setOpen(false);
          }}
          className="rounded bg-blue-600 px-3 py-1 text-sm text-white"
        >
          Create zone
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded border border-gray-300 px-3 py-1 text-sm text-gray-700">
          Cancel
        </button>
      </div>
    </div>
  );
};

export default ShippingSettingsPage;
