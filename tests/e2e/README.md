# End-to-end checks

`flows.mjs` starts against the stack `../.github/workflows/e2e.yml` brings up and
calls one `*Checks(...)` function per subject, each in its own file next to it.
When a check needs to run application code directly, that code goes in a
`*-entry.ts` file and is bundled at check time; `coupon-claim-entry.ts` and
`reconcile-jobs-entry.ts` are the two examples.

## Writing an entry

Two rules, both learned by losing the afternoon:

1. **Bundle with `--format=esm --packages=external`.** The coupon-claim entry's
   `--format=cjs --external:@prisma/client` recipe does not generalise: any
   CommonJS dependency in the graph that calls `require()` dynamically (kafkajs
   does, for `events`) throws "Dynamic require is not supported" once it is
   inlined into an esm bundle, and cjs crashes on `import.meta.url` when the
   graph reaches it. Keeping every node module external avoids both.
2. **Exit explicitly.** If the entry imports a module that schedules work at
   import time - `order-lifecycle.job.ts` schedules the crons on import - the
   process stays alive after the job is done. A hung entry shows up as the
   workflow's 40-minute timeout, which gets retried and then ignored, instead of
   as a red test. Call `process.exit(0)` after printing, and let the `catch`
   set the exit code for a real failure.
