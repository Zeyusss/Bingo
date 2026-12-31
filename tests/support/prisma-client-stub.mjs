// A stand-in for the generated Prisma client, for specs that need the module to exist and never
// reach it at run time.
//
// The generated client is a build artefact: `prisma generate` writes it into node_modules, so a
// checkout that has not run it has no `@prisma/client` to import. A spec whose subject is a script
// or a route that imports the client only for its type then dies at import, for the machine,
// before a case runs.
//
// This module replaces that import. It is not a client: it constructs, it answers `$disconnect`,
// and it does nothing else. What a run under it proves is the code above the client - a table read
// out of a script, a predicate, a refusal, an argument check. What it cannot prove is anything that
// asks the client a question: a query, a raw command, a connection. A case that reaches the client
// at run time is still unrun, and must say so rather than read as green.
//
// It announces itself on stderr, once per process, so a green run under the stub is
// distinguishable from a green run against a real client. It is opted into by inheritance rather
// than by config, because the specs here spawn scripts as child processes: see
// prisma-stub-loader.mjs for the invocation and for why a jest `moduleNameMapper` does not work.
process.stderr.write(
  "prisma-client-stub: @prisma/client is this stand-in, not the generated client - a case that reaches the client at run time is not measured by this run\n",
);

// It answers two things and no more: construction, and the `$disconnect` the scripts call in a
// `finally`. Every other property is `undefined`, so `prisma.orders.findMany(...)` throws a
// `TypeError` at the property rather than returning a row - measured: "Cannot read properties of
// undefined (reading 'findMany')". That is deliberate. A stub that answered a query would let a case
// that forgot to mock pass, and a case that passes for the wrong reason is worse than one that
// fails: a case which genuinely needs a live client must red under this, not go green.
export class PrismaClient {
  constructor() {
    this.$disconnect = async () => {};
  }
}

export default { PrismaClient };
