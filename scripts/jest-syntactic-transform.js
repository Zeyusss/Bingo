// The Jest transform for TypeScript in this repo. It fails a file whose text does
// not parse, then hands everything else to ts-jest with type diagnostics off.
//
// Why this exists instead of ts-jest's own `diagnostics` option: in ts-jest 29 that
// option is a boolean or {pretty, ignoreCodes, exclude, warnOnly}. There is no way
// to say "report syntax and nothing else". `diagnostics: true` reports syntax only
// because `isolatedModules` is on - the day that flag is turned off, it starts
// reporting every type error in every spec and in the app sources the specs import,
// which is how a gate like this gets switched back off instead of fixed.
// `diagnostics: false`, which this repo used until now, lets a spec with a syntax
// error run and pass: ts-jest transpiles it best-effort and the assertions execute.
// This transform parses the file itself, so what it reports does not depend on any
// other setting. Measured on the defect that prompted it: a spec one brace short
// was green, 9 of 9, under `diagnostics: false`; under this transform it fails
// before a single test runs, and its two TS1005 lines name the line.
//
// Cost: one parse per file with the TypeScript parser, no type checker. 762ms for
// all 489 files under tests/.
// The Node floor, checked here because this is the one place every spec passes through.
// `npm run test:unit` guards itself in scripts/check-node-version.js, but `npx jest` and a
// single spec run by hand did not, so a green report could come from a runtime CI does not
// use. A jest `globalSetup` would be the tidier home for it and does not work in this
// repository - any globalSetup breaks the .tsx transform here, measured on master with an
// empty one - so the check rides the transform instead.
//
// Memoised on purpose: the transform is called once per file, and re-reading .nvmrc and
// re-parsing a version for every file would be waste in a hot path. The first file decides
// for the process; the answer cannot change while it runs.
const { refuseIfUnsupported } = require("./jest-node-floor");
let nodeFloorChecked = false;
if (!nodeFloorChecked) {
  nodeFloorChecked = true;
  refuseIfUnsupported();
}

const ts = require("typescript");
const { TsJestTransformer } = require("ts-jest");

// Bumped when the check below changes, so a warm Jest cache cannot keep serving
// output produced by the previous version.
const TRANSFORM_VERSION = "syntactic-1";

const scriptKindFor = (filePath) => {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
};

// The parser's own diagnostics, which are the syntax errors: a missing brace, a
// statement that cannot be read. Nothing here needs a program or a type checker.
const describeParseErrors = (sourceText, filePath) => {
  const file = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    scriptKindFor(filePath),
  );
  const diagnostics = file.parseDiagnostics ?? [];
  if (diagnostics.length === 0) return null;
  const lines = diagnostics.map((diagnostic) => {
    const start = typeof diagnostic.start === "number"
      ? file.getLineAndCharacterOfPosition(diagnostic.start)
      : null;
    const where = start ? `${filePath}:${start.line + 1}:${start.character + 1}` : filePath;
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    return `  ${where} - error TS${diagnostic.code}: ${message}`;
  });
  return [
    `${filePath} does not parse, so it cannot run. A spec with a syntax error used to pass here,`,
    "because ts-jest transpiled it and the assertions ran anyway. Fix the file:",
    ...lines,
  ].join("\n");
};

const wrap = (transformer) => ({
  process(sourceText, sourcePath, options) {
    const failure = describeParseErrors(sourceText, sourcePath);
    if (failure) throw new Error(failure);
    return transformer.process(sourceText, sourcePath, options);
  },
  processAsync(sourceText, sourcePath, options) {
    const failure = describeParseErrors(sourceText, sourcePath);
    if (failure) return Promise.reject(new Error(failure));
    return transformer.processAsync(sourceText, sourcePath, options);
  },
  getCacheKey(sourceText, sourcePath, options) {
    return `${TRANSFORM_VERSION}:${transformer.getCacheKey(sourceText, sourcePath, options)}`;
  },
  getCacheKeyAsync(sourceText, sourcePath, options) {
    return `${TRANSFORM_VERSION}:${transformer.getCacheKeyAsync(sourceText, sourcePath, options)}`;
  },
});

module.exports = {
  // Type diagnostics stay off whatever the config asks for: the parse check above is
  // the gate, and turning type checking back on inside the test run would report the
  // specs' imports rather than the specs.
  createTransformer: (options) =>
    wrap(new TsJestTransformer({ ...(options ?? {}), diagnostics: false })),
  // Exported so the gate's own check can assert what it does and does not report:
  // a type error is not a parse error, and no config setting changes that.
  describeParseErrors,
};
