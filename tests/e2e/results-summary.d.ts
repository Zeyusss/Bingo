// The shapes the summary module takes and returns. Declared beside it rather than converting the
// module to TypeScript, because tests/e2e/flows.mjs requires it at run time and a .ts module would
// move that path.
export type E2eResult = { name: string; ok: boolean; why?: string; pinned?: string };
export declare const resultLine: (result: E2eResult) => string;
export declare const resultLines: (results: E2eResult[]) => string[];
export declare const footerLine: (results: E2eResult[]) => string;
export declare const summaryLines: (
  results: E2eResult[],
  options?: { header?: boolean; footer?: boolean },
) => string[];
