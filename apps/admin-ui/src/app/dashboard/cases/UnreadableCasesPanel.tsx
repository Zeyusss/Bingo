"use client";

// The cases the sweep could not read, and the one thing an operator can do about them.
//
// The sweep names a case document it cannot convert and #1843 records one incident per case and
// generation. Until this panel existed that record had no reader, so an unreadable case was an
// incident nobody could see and the sweep a job that recorded a non-success every quarter hour with
// nothing consuming it.
//
// The panel shows four things and offers one action: the case, the order it belongs to, the field
// whose stored value the schema refuses, and that value as the database holds it - absent when it was
// never written, null when a write landed empty. The action records a repair, which the server
// verifies by re-reading the document before it writes; a case that still does not convert is refused
// there, not here. There is no dismiss control, and that is the point: an incident list whose exit is
// "make this go away" is a different instrument from one whose exit is "I fixed it and can prove it".
import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, RefreshCw } from "lucide-react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { CONFIRM_UNKNOWN_MESSAGE } from "../../../utils/write-outcome";

type StoredValue = { value?: unknown; absent?: boolean; error?: string };

type UnreadableIncident = {
  id: string;
  caseId: string;
  orderId?: string | null;
  field: string;
  step: string;
  observedAt: string;
  runId: string;
  storedValue: StoredValue;
};

/** The stored value as a person reads it, and never as a value it might not be. */
const storedValueText = (stored: StoredValue): string => {
  if (stored?.error) return `not read: ${stored.error}`;
  if (stored?.absent) return "absent - the column was never written";
  if (stored?.value === null) return "null - the write landed empty";
  if (stored?.value === undefined) return "not read";
  return JSON.stringify(stored.value);
};

const when = (stamp: string): string => {
  const at = new Date(stamp);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

const UnreadableCasesPanel = () => {
  const [rows, setRows] = useState<UnreadableIncident[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  // Two places, because the two outcomes belong to different things. A refusal is about one row, so it
  // stays on that row: the operator is working down the list and needs to know which document is still
  // broken. The count of closed incidents is about the panel, and it has to survive the reload that
  // takes the row away, so it is one quiet line above the list.
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  const [closedLine, setClosedLine] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await axiosInstance.get("/order/api/cases/unreadable");
      const list = Array.isArray(res?.data?.incidents) ? res.data.incidents : [];
      setRows(list);
    } catch (err: any) {
      // The route's own words when it has any: "could not be read" is not a diagnosis, and an empty
      // list on a failed read would say the sweep is clean when nothing was asked.
      setError(
        err?.response?.data?.message ||
          "The unreadable cases could not be read. Nothing has been changed; reload before working from this list.",
      );
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const recordRepair = async (incident: UnreadableIncident) => {
    const note = (notes[incident.caseId] ?? "").trim();
    setBusy(incident.id);
    setRefusals((was) => ({ ...was, [incident.id]: "" }));
    try {
      const res = await axiosInstance.post(`/order/api/cases/${incident.caseId}/repair`, { note });
      const closed = Number(res?.data?.closed ?? 0);
      // The row leaving is the confirmation, and a sentence on a row about to disappear can never be
      // read. What survives is the count, above the list, where the reload cannot take it.
      // The case is named because this is the result of an action, not a tally: "1 incident closed"
      // with no case id reads as the state of the list rather than as what the operator just did.
      setClosedLine(
        `Case ${incident.caseId} repaired. ${closed === 1 ? "1 incident closed" : `${closed} incidents closed`}.`,
      );
      // The row leaves the list because the server closed it, not because this screen hid it.
      await load();
    } catch (err: any) {
      // The server's refusal is the useful sentence - "the case still does not convert" is a
      // diagnosis, and a generic failure would leave a person guessing whether the repair landed.
        // A refusal clears the success line. Otherwise a panel could show "Case X repaired" beside a red
      // refusal on the row just attempted, and the operator cannot tell whether their refusal counted.
      setClosedLine("");
      setRefusals((was) => ({
        ...was,
        [incident.id]:
          // The repair may have committed with the reply lost: with no response there is nothing to
          // read, so the fallback cannot claim nothing was changed. The two READ sentences in this
          // file and in cases/page.tsx are a different case and keep their claim, because a read that
          // failed wrote nothing.
          err?.response?.data?.message || CONFIRM_UNKNOWN_MESSAGE,
      }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="mt-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Case records that could not be read</h2>
          <p className="mt-1 text-sm text-gray-600 max-w-3xl">
            The sweep could not convert these case documents, so it did not read them and recorded an
            incident instead. Repair the stored value in the database, then record the repair here: the
            server re-reads the document and refuses unless it converts now. There is no way to dismiss a
            row, because a dismissed row and a repaired one look the same afterwards.
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
        >
          <RefreshCw size={16} /> Refresh
        </button>
      </div>

      {error ? (
        <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>
      ) : null}

      {closedLine ? (
        // An outcome, not more explanation: separated from the paragraph above by a rule and a little
        // weight, so it cannot be read as a fourth sentence of it. Still quiet - the row leaving the
        // list is the evidence, and a banner here would compete with the list on every repair.
        <p
          role="status"
          className="mt-4 border-t border-gray-200 pt-3 text-sm font-medium text-gray-900"
        >
          {closedLine}
        </p>
      ) : null}

      {!loading && !error && rows.length === 0 ? (
        <div className="mt-4 rounded-xl border border-gray-200 bg-white px-6 py-8 text-center text-sm text-gray-600">
          No case record is waiting on a repair.
        </div>
      ) : null}

      {rows.map((incident) => (
        <div key={incident.id} className="mt-4 rounded-xl border border-gray-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="text-sm text-gray-900">
              Case <span className="font-mono">{incident.caseId}</span>
              {incident.orderId ? (
                <>
                  {" · "}
                  <Link className="text-blue-700 underline" href={`/order/${incident.orderId}`}>
                    open the order
                  </Link>
                </>
              ) : (
                <span className="text-gray-500"> · the order could not be read</span>
              )}
            </div>
            <div className="text-xs text-gray-500">
              {incident.step} pass · observed {when(incident.observedAt)}
            </div>
          </div>
          <dl className="mt-3 grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-gray-500">Field the schema refused</dt>
              <dd className="font-mono text-gray-900">{incident.field}</dd>
            </div>
            <div>
              <dt className="text-gray-500">Stored value</dt>
              <dd className="font-mono text-gray-900">{storedValueText(incident.storedValue)}</dd>
            </div>
          </dl>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="flex-1 text-sm text-gray-700">
              What was done
              <input
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                value={notes[incident.caseId] ?? ""}
                onChange={(event) =>
                  setNotes((was) => ({ ...was, [incident.caseId]: event.target.value }))
                }
                placeholder="restored the help request id from the request that opened the case"
              />
            </label>
            <button
              onClick={() => void recordRepair(incident)}
              disabled={busy === incident.id || !(notes[incident.caseId] ?? "").trim()}
              className="rounded-lg bg-gray-900 px-3 py-2 text-sm text-white disabled:opacity-40"
            >
              {busy === incident.id ? "Recording..." : "Record the repair"}
            </button>
          </div>
          {refusals[incident.id] ? (
            // A refusal is not body copy. The one thing this panel must never do is let "the database
            // still refuses this document" read like "done", so it carries the same red the failed read
            // above uses and an icon that does not depend on reading the sentence.
            <div
              role="alert"
              className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
            >
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span>
                {/* The row, named first. An assertive announcement interrupts, and one that names no
                    row leaves the listener holding the sentence and remembering which row had focus.
                    The identifier is the one this row shows above, not the incident id, because a
                    listener matching the announcement to a row can only use what the list says too.
                    The server's sentence follows unchanged - a colon, then exactly what it sent, so
                    the panel still repeats the refusal rather than paraphrasing it. */}
                Case {incident.caseId}: {refusals[incident.id]}
              </span>
            </div>
          ) : null}
        </div>
      ))}
    </section>
  );
};

export default UnreadableCasesPanel;
