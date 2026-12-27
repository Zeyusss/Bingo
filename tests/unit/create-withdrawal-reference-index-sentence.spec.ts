// The sentence a failed withdrawal-index create prints, pinned on both sides.
//
// The row this cut closes exists because the script reported a stale index name as a database read
// failure: an operator read "could not read the database" and checked connectivity and credentials
// while the cause was the old index sitting on the collection. The classification lives in
// scripts/lib/index-create-error.js, which a case can import; the script itself builds a Prisma
// client at load and calls main() at import, so nothing can drive it from here.
import fs from "fs";
import path from "path";
// No extension and no cast: the declaration beside the module is then what this call compiles
// against, which is the only thing that makes the declaration more than decoration.
import {
  classifyIndexCreateFailure,
  type IndexCreateFailure,
} from "../../scripts/lib/index-create-error";

const SCRIPT = path.join(__dirname, "../../scripts/create-withdrawal-reference-index.mjs");

describe("the sentence a failed index create prints", () => {
  it("reads the recorded P2010 stale-index reply as a stale index, and names the old one", () => {
    // The exact text recorded on a scratch replica set when the collection carried
    // withdrawal_requests_one_reference_per_shop and the script asked for the new name. Through
    // Prisma the server's sentence arrives inside P2010 with the code reported as unknown, so the
    // classifier cannot lean on the code alone.
    const message =
      "Raw query failed. Code: `unknown`. Message: `Index already exists with a different name: withdrawal_requests_one_reference_per_shop`";
    const failure: IndexCreateFailure = classifyIndexCreateFailure(message);
    expect(failure).toEqual({
      kind: "stale-index",
      oldName: "withdrawal_requests_one_reference_per_shop",
    });
    // Typed from the declaration, not inferred: `toEqual` takes anything, so without this a drifted
    // return shape - `oldName: number`, say - would still compare equal to nothing and pass. This
    // line is what makes the declaration load-bearing rather than decorative.
    const oldName: string | null = failure.kind === "stale-index" ? failure.oldName : null;
    expect(oldName).toBe("withdrawal_requests_one_reference_per_shop");
  });

  it("is still a stale index when the server gives the code and no name", () => {
    // The second sentence this cut prints: the index is in the way and the server did not say
    // what it is called, so the script must not print a name it does not have.
    const failure: IndexCreateFailure = classifyIndexCreateFailure("Error code 85 (IndexOptionsConflict)");
    expect(failure).toEqual({
      kind: "stale-index",
      oldName: null,
    });
  });

  it("leaves a connectivity failure to the read-failure sentence", () => {
    // The branch must not swallow the case it was not written for: a run that could not reach the
    // server measured nothing, and telling that operator about an index would send them to the
    // wrong place in the other direction.
    const unreachable: IndexCreateFailure = classifyIndexCreateFailure(
      "Can't reach database server at localhost:5432",
    );
    expect(unreachable).toEqual({ kind: "other", oldName: null });
    const noMessage: IndexCreateFailure = classifyIndexCreateFailure(undefined);
    expect(noMessage).toEqual({ kind: "other", oldName: null });
  });

  it("is what the script's catch asks, so the pattern is not a second copy beside it", () => {
    const source = fs.readFileSync(SCRIPT, "utf8");
    expect(source).toContain("const failure = classifyIndexCreateFailure(message);");
    expect(source).toContain('if (failure.kind === "stale-index")');
    // Two copies of one sentence is one edit away from a deploy log that names the wrong cause
    // again, which is the defect this row was filed for.
    expect(source).not.toContain("IndexOptionsConflict|Index already exists");
  });
});
