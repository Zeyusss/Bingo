// The job-id rule, on its own so a reader that is not the app can import it.
//
// The end-to-end check counts rows per job against the registry and the recorded set,
// and it used to carry its own copy of this table and this transform. A second copy of
// a rule is a test that can agree with itself while the page is wrong: the copy and the
// page move together only as long as someone remembers to move both.
//
// The constraint that keeps this readable from a plain node process: it has no imports and
// it must stay strippable - no enum, no namespace, no parameter properties - because
// tests/e2e/job-id.mjs imports it directly under the Node 24 pin in .nvmrc rather than
// building it. Adding any of those three would break that import, so this is the file to
// read before adding one.

// The id a job is scheduled under and the id its runs are recorded under are not the
// same string, and that is the convention rather than an accident: every scheduled job in
// the services is scheduled hyphenated (`seller-ledger-repair`) and records underscored
// (`seller_ledger_repair`). The join between the two lived in the admin dashboard alone, so
// a monitor, a script or a person asking for the name the schedule publishes got an empty
// key - and an empty key reads exactly like a job that has never run, which is the
// reassuring answer to a question nobody could answer. The rule belongs here, beside the
// keys it names, and every reader resolves through it.
//
// The cart jobs register under a third spelling and record under the display table's name,
// so the separator alone does not join those four (row 499).
export const JOB_ID_ALIASES: Record<string, string> = {
  "cart-daily-reminder": "abandoned_cart_daily_reminder",
  "cart-followup-reminder": "abandoned_cart_followup_reminder",
  "cart-weekly-cleanup": "abandoned_cart_weekly_cleanup",
  "cart-monthly-cleanup": "abandoned_cart_monthly_cleanup",
};

/**
 * The id a run is recorded under, from either name a caller might hold.
 *
 * A recorded id passes through unchanged (no hyphen to replace, and none of the aliases
 * are underscored), so a reader that already knows the record's name is not surprised.
 */
export const canonicalJobId = (id: string): string => {
  const aliased = JOB_ID_ALIASES[id];
  if (aliased) {
    return aliased;
  }
  return id.replace(/-/g, "_");
};
