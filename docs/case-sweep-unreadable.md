# When the case sweep says a document is unreadable

`case_sweep` reads three pages of `order_cases` every fifteen minutes and names any document it
could not convert. One document missing a required field makes the run record **Failed** for as
long as it exists, and that is deliberate: the sweep covered fewer orders than its page asked for,
and a green run over a page nobody could read is the silence this was written to end.

This page is the diagnosis path. It is read-only. There is no repair command here, and none is
coming from this document: an unreadable case is repaired by a person who decides what the missing
value should be, and a command that guessed it would be writing a business record on a guess.

## What the sweep says, and where

- The run's log line: `[case-sweep] run <id> could not read case <case id> on the <step> page: the
  stored "<field>" does not match the schema (<error>). The rest of the page was read and this case
  was not looked at.` The `<step>` is `due`, `answered` or `freeze`, which tells you which pass
  found it.
- The run's details, on the cron dashboard: `unreadable` lists one entry per document, with `step`,
  `id` and `field`. `failed` is the other list and a different problem: a step that did not finish -
  a claim, a release or a freeze that threw, or a freeze refused because another open case still
  holds the order. Some of those are retried by the next run and some are not: the refused freeze is
  a race that the next page leaves out rather than a write to retry, so the list is not a promise
  that everything in it will be attempted again.
- The dashboard row reads `Failed - 1 unreadable` or `Failed - 2 processing failures`, and both
  counts when both happened. The counts carry no denominator because the sweep reads a limited page,
  not a population.

## What to check, read-only

1. **The document, as raw BSON.** A projection in the database shell returns the stored values and
   does not run them through the schema, which is the only way to see a field the typed read
   refuses to map:

   ```
   db.order_cases.find({ _id: ObjectId("<case id>") }, { orderId: 1, status: 1, helpRequestId: 1 })
   ```

   This is not a typed read and it proves nothing about whether the document converts: it shows what
   is stored. The typed read that selects the malformed field is the failing one, and that failure
   is the diagnosis, not something to work around.

2. **The order it belongs to.** `orderId` is on the same document and the raw read above returns it.
   The order page is where the case is read and decided once it converts.

3. **The order's hold, checked separately.** The two repair passes reach the case differently, and
   an unreadable document costs both of them their answer. The release pass takes the orders carrying
   the stale-freeze marker and then reads the case by `order.openCaseId` with a typed read; on an
   unreadable case that read throws, and the run records it as a `release` step that did not finish.
   The freeze pass reads its own page of open cases through the page reader, which leaves the
   unreadable document out. So restoring readability is what lets either pass answer, and it is not
   a promise that the order will be released: if the order carries `fundsFrozenAt` with this case as
   its `openCaseId`, a person checks the order's hold themselves rather than assuming.

4. **What the case should have pointed at.** If `helpRequestId` is the missing field, the help
   request that opened the case is the value, and the case's own `case_events` rows are the record
   of when it opened. Read them by `caseId`; they are a separate collection and they convert.

## What this does not tell you to do

- Do not write the field from a script until someone has decided the value. A guessed
  `helpRequestId` makes the case readable and wrong, which is worse than a case that says it cannot
  be read.
- Do not delete the case or the order to clear the red. The red is the only thing reporting that a
  record needs a person.
- Do not mark the run as ignored. A muted sweep is the state this row exists to leave behind.

## How to verify a repair

Three results, each recorded on its own. None of them is inferred from another.

1. **The typed read of the case.** Read the document the way the application reads it, selecting the
   field that was failing. It converts, or the repair did not land. This result stands alone: the raw
   projection above is not this check, and a sweep that could not answer does not change it.

2. **Sweep coverage.** Record it only when a run carries positive evidence explicitly keyed to this
   case. If the run carries none, write that sweep coverage is unverified. Do not read coverage out
   of a list keyed by some other record, and do not treat a case's absence from a list as evidence
   that the sweep reached it: a page can be full before the sweep gets there, a pass may not have
   run, and a case that needed no action leaves no line at all. Unverified is a result about the
   sweep, and it does not contradict the typed read above.

3. **The order's release or hold.** Check it separately, against the order id, and never read it from
   something keyed by the case. A repaired case is one the release pass can answer for, not one it
   has released.

A later run may still record Failed for other work, including other unreadable documents or a step
that did not finish. The word beside the job is not any of the three results.
