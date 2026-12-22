import prisma from "@packages/libs/prisma";
import { conversionFieldOf, isConversionFailure } from "./conversion-failure";

/**
 * A page of `order_cases`, with the documents Prisma could not convert named instead of thrown.
 *
 * `helpRequestId` is required in the schema, so a document written without one - a truncated
 * seed row, a restore, a hand edit - makes any read that maps it throw `P2032`. The field cannot
 * be filtered on to keep that document out: the generated filter is `StringFilter`, not
 * nullable, so "rows where this required field holds a value" is not expressible, and a row that
 * is missing it matches neither `null` nor `not: null`. The document can therefore only be found
 * after a read has failed on it, which is what this does.
 *
 * Why a page reader and not a try/catch at the call site: the sweep's page is ordered and
 * limited, so one unconvertible document costs the whole page - and the page is the same page
 * next run, because the ordering puts the same cases at its head. Every case behind that
 * document goes unlooked-at for as long as it is there, which for the case sweep means the money
 * drift it exists to catch is not caught and nothing says so.
 *
 * The cost on a healthy page is one read, exactly what it was before. On a page with a bad
 * document it is one id-only read of the page plus a bisection within it, so it grows with the
 * page (twenty-five rows) rather than with the collection.
 *
 * What it does not do: it does not decide what an unreadable case means. It hands back the rows
 * it could read and the documents it could not, and the caller reports the second - a reader
 * that dropped them silently would move the missing population rather than close it.
 */
export const CASE_PAGE_ROUNDS = 3;

export type UnreadableCaseDocument = { id: string; field: string; error: string };

export type CasePage = { rows: any[]; unreadable: UnreadableCaseDocument[] };

type PageQuery = { where: any; orderBy?: any; take: number };

/**
 * The ids in a page that cannot be converted, each with the field its own error named.
 *
 * The ids come from a read that selects `id` alone, which cannot fail on the document being
 * looked for - the same reason the wallet's malformed-row search starts there. The probes then
 * bisect within the page: a chunk that throws holds at least one bad document, and a chunk of
 * one is the document itself.
 */
const unreadableInPage = async (
  client: any,
  input: PageQuery,
  alreadyExcluded: string[],
): Promise<UnreadableCaseDocument[]> => {
  const pageWhere = alreadyExcluded.length ? { ...input.where, id: { notIn: alreadyExcluded } } : input.where;
  const ids = (
    (await client.order_cases.findMany({
      where: pageWhere,
      orderBy: input.orderBy,
      take: input.take + alreadyExcluded.length,
      select: { id: true },
    })) as { id: string }[]
  ).map((row) => String(row.id));

  const bad: UnreadableCaseDocument[] = [];
  const probe = async (chunk: string[]): Promise<void> => {
    if (chunk.length === 0) return;
    try {
      await client.order_cases.findMany({ where: { ...input.where, id: { in: chunk } } });
    } catch (error) {
      if (!isConversionFailure(error)) throw error;
      // A conversion failure that names no column is about the read rather than about a value in
      // a document - the same boundary #2540 gated four sites on. Naming it here would put
      // `its "unknown" is not a value this record can convert` in front of an operator, which is
      // a field that does not exist; the page answers as a failed read instead.
      if (conversionFieldOf(error) === "unknown") throw error;
      if (chunk.length === 1) {
        // The row's own error, not the page's. Two documents can fail on different fields, and a
        // report that named the first one's field for both would send a person looking in the
        // wrong place - which is the same class of mistake as the generic throw this replaces.
        bad.push({
          id: chunk[0],
          field: conversionFieldOf(error),
          error: String((error as any)?.message ?? error),
        });
        return;
      }
      const half = Math.ceil(chunk.length / 2);
      await probe(chunk.slice(0, half));
      await probe(chunk.slice(half));
    }
  };
  for (let i = 0; i < ids.length; i += 200) await probe(ids.slice(i, i + 200));
  return bad;
};

/**
 * Read the page, and name the documents it could not convert.
 *
 * `unreadable` empty means the page converted cleanly and `rows` is the whole page. `unreadable`
 * non-empty means those documents are not in `rows` and the caller has to say so. An error that
 * is not a conversion failure is re-thrown: an unreachable database is not an unreadable
 * document, and turning it into a short page would be the silent coverage loss this exists to
 * stop.
 */
export const readCasePage = async (client: any = prisma, input: PageQuery): Promise<CasePage> => {
  const rows: any[] = [];
  const unreadable: UnreadableCaseDocument[] = [];
  const excluded: string[] = [];

  for (let round = 0; round < CASE_PAGE_ROUNDS; round += 1) {
    try {
      const page = await client.order_cases.findMany({
        where: excluded.length ? { ...input.where, id: { notIn: excluded } } : input.where,
        orderBy: input.orderBy,
        // As many again as were left out. The page is ordered and limited, so excluding a
        // document without widening the read hands back a page one order short, and the order
        // behind it is never reached - the same missing population, by a quieter route.
        take: input.take + excluded.length,
      });
      rows.push(...((page ?? []) as any[]));
      return { rows, unreadable };
    } catch (error) {
      if (!isConversionFailure(error)) throw error;
      const found = await unreadableInPage(client, input, excluded);
      // A conversion failure that names no document is not something this can narrow, and
      // answering an empty page for it would be a guess about coverage.
      if (found.length === 0) throw error;
      for (const document of found) {
        if (excluded.includes(document.id)) continue;
        excluded.push(document.id);
        unreadable.push(document);
      }
    }
  }

  // Out of rounds with the page still failing: the rows read so far and the documents named so
  // far, which is a short page the caller reports rather than a throw that takes the run.
  return { rows, unreadable };
};
