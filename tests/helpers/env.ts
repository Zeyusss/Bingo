// The one cast that writes to process.env.
//
// Next's global augmentation (next/types/global, reached through the bare `next` specifier)
// declares NODE_ENV required and readonly in ProcessEnv. It arrives in the shared specs program
// the moment any spec imports a module that imports bare `next`, and from then on a plain
// `process.env.NODE_ENV = ...` fails to compile in every spec the program holds, not only the
// spec that imported it. The cast lives here once so the next spec that needs to set a variable
// has somewhere to go instead of inventing its own.
const writableEnv = (): Record<string, string | undefined> =>
  process.env as Record<string, string | undefined>;

export const setEnv = (key: string, value: string): void => {
  writableEnv()[key] = value;
};

export const unsetEnv = (key: string): void => {
  delete writableEnv()[key];
};

export const setNodeEnv = (value: string): void => setEnv("NODE_ENV", value);

export const unsetNodeEnv = (): void => unsetEnv("NODE_ENV");
