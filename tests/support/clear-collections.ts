/**
 * Empty a list of collections, and say which ones it could not.
 *
 * A clear written as a bare loop stops at the first model that throws, and every collection after
 * it stays dirty for every case that follows. That is worse than a red case: the file this came
 * from seeds a foreign decided row before any case runs, and its central assertion measures the
 * difference that row makes - so a partly cleared database is how the case passes for the wrong
 * reason, on a run whose log shows one delete that failed.
 *
 * So every model is attempted, and the failure is reported once, naming the models that were not
 * emptied and why. The throw is kept on purpose: a suite must not carry on against a database it
 * could not clear, and the error is the only place the model's own code (P2021, P2024, a write
 * conflict) reaches the log with the model's name attached.
 */
// The database-name guard, called here because this is the file that empties collections: a
// helper that removes rows is a caller of the test database like any suite, and the guard only
// protects a caller that calls it. It is called unconditionally: this function never opens a
// connection - it is handed a client and empties it - so the environment variable says nothing
// about whether rows can go. Guarding the variable rather than the clear would fail open for a
// caller holding a real client with no variable set, which is the case the guard exists for.
const { assertTestDatabase } = require("./test-database");

export type ClearFailure = { model: string; error: unknown };

export const clearCollections = async (
  client: Record<string, { deleteMany: (where: Record<string, never>) => Promise<unknown> }>,
  models: readonly string[],
): Promise<void> => {
  // How long the clear took, in the message: the first file that reported this failure documents
  // in its own header that it does not finish on a small box and has to be run in partitions, and
  // CI runs it whole. One number separates "this lane is too slow" from "this delete is broken"
  // without anyone opening a log.
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "the clear helper");
  const startedAt = Date.now();
  const failed: ClearFailure[] = [];
  for (const model of models) {
    try {
      await client[model].deleteMany({});
    } catch (error) {
      failed.push({ model, error });
    }
  }
  if (failed.length === 0) return;
  const named = failed
    .map(({ model, error }) => {
      const code = (error as { code?: string })?.code;
      const message = (error as { message?: string })?.message;
      return `${model}${code ? ` (${code})` : message ? ` (${message})` : ""}`;
    })
    .join(", ");
  throw new Error(
    `the clear could not empty ${failed.length} of ${models.length} collection(s) after ${Date.now() - startedAt} ms: ${named}. The rest were emptied, and the cases after this one must not run against a partly cleared database.`,
  );
};
