// The shapes `error-census.js` returns, written from the module.
//
// `collectResponses` walks `apps/` and `packages/`, finds every `.json({...})` literal that answers
// a failure, and reports one record per response: the file it is in, the line, the service, the
// status as written in the source, the literal's top-level keys, the shape those keys make, and the
// body with its whitespace collapsed.
export interface CensusResponse {
  file: string;
  line: number;
  service: string;
  /** The status as the source writes it (`"429"`, `"500"`, or a non-literal's text). */
  status: string;
  keys: string[];
  shape: string;
  body: string;
}

export function collectResponses(): CensusResponse[];
export function census(): {
  total: number;
  byShape: Record<string, number>;
  byService: Record<string, Record<string, number>>;
  responses: CensusResponse[];
};
export function shapeOf(keys: string[], rel: string): string;
export function topKeys(literal: string): string[];
export function closingBrace(src: string, at: number): number;
