# The gates a cut has to pass

A PR body's gates line is typed by whoever cut it. The set of checks the `main` job runs is larger
than anything anyone types, and the difference is where landings break: on 2026-12-29 two cuts were
pushed with a step red that the body's gates line did not list - a money-refusal surface check, then
an optional-column filter whose pin moved when the cut edited the function it pins - and both were
caught by a reviewer rather than by the cutter.

So the source is the workflow, not a list.

```
node tools/run-main-gates.mjs
```

It reads `.github/workflows/ci.yml`, selects every step of the `main` job whose `run:` invokes `node`
on a path under `scripts/` - whatever comes before it, an inline environment assignment or a heap
flag - and executes those lines exactly as written, because the arguments and the environment are part
of the check. 37 of the job's 47 steps are selected at the head this was cut against; the other ten
start jest, nx or tsc directly and are not this tool's.

`--workflow <path>` reads a different workflow, resolved against the working directory, and runs its
steps from there. It exists for the case beside the tool, which has to hand it a step that passes and
a step that fails - a case cannot make this repo's own `ci.yml` fail on demand, so `FAIL`, `ALLOW` and
`RUNTIME` would stay unproven. A run that uses it says so on its first line, naming the file it read
and the tree it ran from, because a real run quietly pointed at another workflow would report on
gates nobody meant to gate.

The caller owns the tree: the steps run from the working directory, so whoever supplies a workflow has
to run from the directory holding the scripts that workflow names. Point the tool at a fixture's
workflow and forget the `cwd`, and every step quietly exercises this repo's scripts against someone
else's step list - a green that judged the wrong files, with nothing in the output to say so.

Read the output by its labels:

- `PASS` - it ran and exited 0.
- `FAIL` - it exited non-zero. Its command and the last twelve lines of output are printed under it,
  so a reader can repeat the command rather than guess at it.
- `ALLOW` - it failed, and its name or command was given to `--allow`. An exception is only an
  exception if it is in the command a reviewer can repeat; `--allow` needs at least four characters,
  because a one-letter needle would exempt most of the job and still print as deliberate.
- `SKIP` - it was selected and not run, with the reason. Four reasons, and every one is printed:
  - **it is gated**: CI runs it only when an earlier step's outcome matches, and this tool cannot
    evaluate that (`Name the failing cases` is gated on the unit suite having failed);
  - **its run block is more than one command**: running the fragment the tool recognises would judge
    a file an earlier command was meant to write (`Lint` is `npx nx`, `npx eslint`, then the
    summary);
  - **it is a type gate** (`scripts/typecheck-*`): it compiles the tree with a 6GB heap and belongs
    to the type-check commands below, which a cut runs itself;
  - **it reads a file that is not here** (`--log`, `-o`, `--report`): an earlier step in the job
    writes it, and `unit-summary.js` exits 0 on a missing log while saying it counted nothing.
- `RUNTIME` - it refused this runtime rather than judging the tree, read off the Node floor's own
  sentence (`This repository targets Node <n> ...`). Every process that shells into jest refuses with
  that text, and `check-node-version.js` is the only place it is written.
- `ENV` - it refused this box rather than judging the tree, read off the dependency's own sentence in
  the step's output: `No redis-server found`, or `mkdtemp` reporting `EMLINK`, `ENOSPC` or `EACCES`.
  The redis build is a selected step now (`node scripts/ensure-redis.mjs`, one command), so a run
  with network builds the binary itself and the suites find it. What still lands here is the box that
  cannot: no network, so the download fails, or a temp root that cannot make a directory. The run prints one
  line naming what the box lacks, the remedy under it, and every path the output blamed, and it is
  one line rather than four red suites on purpose: a lane that learns to read four reds as normal
  learns it about every red after them.

Each step is run with a `$GITHUB_ENV` file, the way CI runs it, and whatever a step writes there is
applied to the steps after it and printed as `ENVSET <step> carried <KEY>=<value>`. That is not
decoration: the step that builds redis-server exports `REDIS_TEST_BIN` for the unit suite, and a tool
that dropped it judged the suite without the binary the job had just installed for it - four red
suites on 2026-12-31.

A scan that selected nothing exits 2, because a scan that matched nothing has judged nothing. A run
whose only failures were `ENV` exits 3: it finished, it judged everything it could, and what it could
not judge was the box. The
first version of this tool printed `PASS` for a lint that never ran: it kept the `node scripts/`
fragment of the `Lint` step, which is the summary alone, and a report file already on disk was judged
as a lint. The reviewer tried the same shape with an empty report and it answered `FAIL`, so the mechanism reproduces only with a report shaped like a full run - which is the point: the tool could not tell a report it had just produced from one that was already on disk. Every
label above exists because of a green that judged nothing.

## What is not in it

The job also runs the unit and integration suites, the type gates and ESLint. Those are their own
instruments with their own commands, and this tool does not replace them:

- `npx jest -c jest.unit.config.js <files>` for the specs a cut touches, plus every suite that
  imports the changed module;
- `node scripts/lane-typecheck.mjs` (`npm run typecheck:lane`) for the type gates the `typecheck` job runs on a diff: the changed specs,
  the changed files under `tests/`, the app and package projects the diff touches, and the TypeScript
  under `scripts/`. One command rather than four, because a list of four commands is a list a lane runs
  three of, and the check that goes missing is the one nobody noticed was a list item. It prints one
  line per arm, so an arm that measured nothing reads as a skip and never as a green, and it exits 1 on
  the first diff that does not type-check. It is also what a lane in a fleet that hands bundles needs
  instead of a pre-push hook: a lane that does not push never runs the hook;
- `node --max-old-space-size=3072 node_modules/typescript/bin/tsc -p <app>/tsconfig.app.json --noEmit`
  for the service the cut touches;
- ESLint itself. Its step is `SKIP` here, and a green from this tool is not a lint that happened.

On a box that is not the pinned Node, every check that shells into jest fails for the runner and not
for the code, and **the spec a cut adds is unverified until CI runs it**. Two red checks and a suite
that will not start look like a broken sandbox, and the easy reading - "these are probably fine" - is
the one that ships a spec nobody ran. `ALLOW_UNSUPPORTED_NODE` is for a deliberate exception and is
not a way to make the `RUNTIME` label go away: a step that runs under it prints `overrode the runtime`
on its own `PASS` line, naming the Node it found and the Node the repository pins, and the closing
summary counts it beside the refusals - so a green that was not judged on the pinned Node reads as
that and not as an ordinary green.

The next increment is those four: the job already names their commands, so the work is deciding what
a local run of jest, tsc and ESLint can stand for without the artifacts the job produces around
them - not finding out what to run.

## The six scripts that fail when invoked any other way

A blanket `--strict` across the guard manifest is the wrong instrument, because six scripts are about
how they are called rather than about the tree. Each of these needs what its workflow line already
gives it:

| script | what it needs |
| --- | --- |
| `check-deploy-env.js` | `COOKIE_SAME_SITE` and `REFRESH_TOKEN_SECRET` set inline |
| `check-attribution-names.js` | `--range <a..b>`, or `--field <label>` with `--file` or `--text` |
| `check-job-timezones.js` | no argument: it defaults to the repository root, so a bare run is the real one and `--strict` is read as a path |
| `lint-summary.mjs` | an ESLint report path, not a flag |
| `check-node-version.js` | Node at the version `.nvmrc` pins; on any other it refuses and says so |
| `repair-refunded-minor-double-count.mjs` | `--self-check`, or a database for its real run |

That table is the six that fail when *invoked* differently. The `SKIP` reasons above are about a step
this tool cannot run whole, which is a different fact.

## Before a cut is reported

A cut is not delivered by naming its head. The bundle lives in the cutter's filesystem and reaches the
landing hand only through whoever relays it, so "it is at `<sha>`, bundle attached" is the whole of
the claim: if the attachment did not arrive, the head does not exist on the other side, however
precisely it was named. On 2026-12-29 the landing hand reported searching 45 repositories and 145
bundles on its own side and finding none of three cuts, because the paths looked the same and the
filesystems were not.

**A body carries no sha.** It says what the cut does, why, what was measured and the file list; the head,
the tree and the patch-id belong to whoever serves the cut. A sha in a body goes stale on every re-parent,
and the body-shas check refuses any sha that is not the one being served, so each one costs a
serve-and-recheck cycle - four of five bodies written one afternoon carried one.

Run the tool, then the suites and type gates above, then write the gates line from what the commands
printed - not from what was run last time. A gates line is a claim a reviewer will check by running
the same commands, and the only way it stays true is if it is copied from their output.

**A cut that adds a CI step runs that step's own command against its own diff, and reports the exit code
with it.** On 2026-12-30 a step was cut whose first execution was the pull that added it, and it red on
its own diff: the check compared a cut's added lines against master, the cut added a manifest entry whose
first two lines repeat in every other entry, and the step reported the cut as duplicating itself. Nothing
in the body had to be false for that - no gates line was missing, because no gates line was required.

The requirement is the pair: the command, quoted as it was run, and the exit code it printed. A command
without its exit code is indistinguishable from a command carried in a note, and a body that pastes a
command nobody ran reads exactly like one that ran it.

## The registers that count specs

Five checks compare a table against the tree, and a cut that adds or changes a spec is what moves them.
They are cheap, local and runnable in one pass, and until this section existed no document named any of
them: a lane learned each one by being refused by it, and the workaround was one person's memory.

- `node scripts/spec-text-reads.js --check` - `tests/spec-text-reads.json` maps which spec reads which
  script's text, and `tests/spec-text-reads-blind.json` records the sites a spec reads through a path the
  scanner cannot resolve. A spec that constructs the path it reads lands in the blind record; `--write`
  adds the line.
- `node scripts/check-mjs-coverage.mjs` - every `.mjs` in `scripts/` is named by a CI step, by a spec, or
  listed with a reason, and a stale allowance fails rather than passes.
- `node scripts/check-guard-manifest.js` - it takes no flag and needs none: it fails closed by default.
  Every guard script is wired to a step or a spec, or declared manual, and a manifest entry that is no
  longer wired fails the check.
- `node scripts/check-collected-specs.mjs` - the specs on disk under `tests/unit` and `tests/integration`
  are exactly what each jest config collects. A spec in a subdirectory, or one named so a config's
  pattern misses it, is on disk and never run.
- `node scripts/check-once-queue-hygiene.js --strict` - the once-queue's entries stay one-way.

Three of the five are CI steps in their own right, which is why a lane meets them as a refusal after the
pull is up. Two - `check-collected-specs` and `check-mjs-coverage` - run only inside `npm run test:unit`,
so a lane that runs `npx jest` directly, which is what the suites step above tells it to do, skips both.
Run all five before the pull goes up; the green they produce is the one CI cannot give you.

**A guard and the spec beside it are two instruments, and only one catches a stale number.** Set the
recorded once-queue population one below the number the tree produces, in
`scripts/check-once-queue-hygiene.js`, and `--strict` still exits 0 while
`tests/unit/once-queue-hygiene.spec.ts` reds on the two lengths. One below rather than a figure of its
own: the relation holds at every base, and a number written here would be a measurement with no command
beside it - which is the defect this document is about. The guard checks the shape of the population; the
spec checks the number against the tree. A green guard is a statement about shape only, so run the spec as
well, and the same holds for every register here that has a spec pinning its figures.

**Look for the file that already does the job before you add one.** This is a grep, not a step: before
a pull goes up, search the tree for the thing being added - the helper, the stub, the guard, the spec -
by its name and by what it does. One pull added two `.mjs` Prisma stubs under `tests/support/`;
`tests/unit/stubs/prisma-client-stub.mjs` already did that job, with `prisma-hooks.mjs` and
`prisma-register.mjs` beside it and a spec that already loads it. The pair would have been a second
implementation of a loader that has one, and the question a reviewer has to ask of it - which of these
does the next test import? - has no answer that stays true. `grep -rln "prisma-client-stub\|PrismaClient"
tests/` answers it in a second, and the pull becomes one line instead of two files. Nothing runs this:
it is the cutter's search, and the cost of skipping it is a duplicate someone else has to find.
