// The types for open-case-duplicate-close.js. The module is plain JS because the deploy script
// that creates the one-open-case index runs it without a TypeScript build, and the order
// service's decision path imports the same file - one writer, two callers.
export const OPEN_STATUSES: string[];
export const OPEN_CASE_SELECT: Record<string, true>;
export const DUPLICATE_CLOSE_REASON: string;

export type OpenCaseRow = {
  id: string;
  status?: string | null;
  openedAt?: Date | string | null;
  fundsFrozenAt?: Date | string | null;
};

export type OrderMoney = { id: string; refundOwedMinor?: number | null } | null;

export declare const isOpen: (row: { status?: string | null } | null | undefined) => boolean;
export declare const moneyedCaseIds: (group: OpenCaseRow[], order: OrderMoney) => string[];
export declare const canonicalCaseFor: (
  group: OpenCaseRow[],
  order: OrderMoney,
) =>
  | { ok: true; keepId: string | null; removeIds: string[] }
  | { ok: false; reason: "more_than_one_holds_money"; moneyed: string[] };

export declare const closeDuplicateCase: (
  client: any,
  input: { caseId: string; keptCaseId: string; actorId?: string | null; actorType?: string; now?: Date },
) => Promise<
  | { ok: true; alreadyClosed: boolean; keptCaseId?: string }
  | { ok: false; reason: string; status?: string }
>;

export declare const closeDuplicatesOnOrder: (
  client: any,
  orderId: string,
  options?: { now?: Date },
) => Promise<
  | { ok: true; keptCaseId: string | null; closed: Array<{ caseId: string; [key: string]: unknown }> }
  | { ok: false; reason: string; orderId: string; moneyed: string[] }
>;
