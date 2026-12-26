// The build guard's own table, pinned.
//
// #2598 put a throw in each UI's `next.config.js`: a production build refuses when a public URL
// variable it needs is unset or empty, because Next inlines `NEXT_PUBLIC_` values at build time and
// an absent one becomes the word `undefined` inside every URL that interpolates it. The predicate
// asked only about empty - and on 25 Dec a build of the user UI shipped `/undefined/signup`, which
// is what the word looks like once it reaches an href. So the guard has to ask about the words as
// well, and this case is the table it asks: unset, empty, whitespace, `undefined`, `null`, and a
// real address.
//
// It reads each app's predicate from the app's own config rather than a copy here, so the case and
// the build cannot drift: the function is exported beside the composed config precisely so it can
// be asked without a build. Requiring the config under NODE_ENV=test does not run the throw - the
// guard only arms in production - and nothing here builds anything.
type Predicate = (env: Record<string, string | undefined>) => string[];

const APP_DIRS = ["user-ui", "admin-ui", "seller-ui"] as const;

const predicateOf = (app: string): Predicate => {
  const config = require(`../../apps/${app}/next.config.js`) as { missingPublicUrlVars?: Predicate };
  if (typeof config.missingPublicUrlVars !== "function") {
    throw new Error(`${app}/next.config.js does not export missingPublicUrlVars, so the guard has no table to pin`);
  }
  return config.missingPublicUrlVars;
};

const everyRequired = (missing: Predicate): string[] => missing({});

describe("the build guard over the public URL it requires", () => {
  it("counts the literal words as missing, not just an empty value", () => {
    const missing = predicateOf("user-ui");
    // The rest of user-ui's list, satisfied, so the table below is about one variable only.
    const rest = { NEXT_PUBLIC_SERVER_URL: "http://localhost:3000", NEXT_PUBLIC_SERVER_URI: "http://localhost:8080" };
    const user = { NEXT_PUBLIC_SELLER_SERVER_URI: "http://localhost:8080" };

    expect(missing({ ...rest })).toEqual(["NEXT_PUBLIC_SELLER_SERVER_URI"]);
    expect(missing({ ...rest, NEXT_PUBLIC_SELLER_SERVER_URI: "" })).toEqual(["NEXT_PUBLIC_SELLER_SERVER_URI"]);
    expect(missing({ ...rest, NEXT_PUBLIC_SELLER_SERVER_URI: "   " })).toEqual(["NEXT_PUBLIC_SELLER_SERVER_URI"]);
    // The two words this case exists for: both are non-empty strings, so the empty check passed
    // them and the build shipped a link to `/undefined/signup`.
    expect(missing({ ...rest, NEXT_PUBLIC_SELLER_SERVER_URI: "undefined" })).toEqual(["NEXT_PUBLIC_SELLER_SERVER_URI"]);
    expect(missing({ ...rest, NEXT_PUBLIC_SELLER_SERVER_URI: "null" })).toEqual(["NEXT_PUBLIC_SELLER_SERVER_URI"]);
    expect(missing({ ...rest, ...user })).toEqual([]);
  });

  it("asks the same question in all three apps, over every variable each one requires", () => {
    for (const app of APP_DIRS) {
      const missing = predicateOf(app);
      const names = everyRequired(missing);
      // An app with no required variable would make every assertion below vacuous.
      expect({ app, required: names.length > 0 }).toEqual({ app, required: true });
      const satisfied = Object.fromEntries(names.map((name) => [name, "https://example.test"]));
      expect({ app, missing: missing(satisfied) }).toEqual({ app, missing: [] });
      for (const name of names) {
        for (const word of ["undefined", "null", ""]) {
          expect({ app, name, word, missing: missing({ ...satisfied, [name]: word }) }).toEqual({
            app,
            name,
            word,
            missing: [name],
          });
        }
      }
    }
  });
});
