// The job-id rule the services use, read here instead of copied.
//
// The end-to-end check counts rows per job against the registry and the recorded set, so it
// needs the same canonicalisation the admin page uses. It carried its own table and its own
// transform, which is a second copy of a rule: the copy can keep agreeing with itself while
// the page it is checking has moved.
//
// This imports the TypeScript module directly. .nvmrc pins Node 24 and CI installs it, and
// type stripping is on by default there, so there is nothing to build: no spawn, no esbuild
// on the test path, no cwd-relative bundle path and no cache artifact to go stale. What it
// replaces was worse than it looked - the old call ran at module scope with cwd-relative
// paths, so importing this file from anywhere but the repo root did not fail cleanly, it made
// npx reach for the network and then failed, and because flows.mjs imports this at :18 the
// failure took down every flow in that file rather than the one check that needs the rule.
//
// The constraint that keeps it working, and the reason this is a re-export rather than a
// wrapper: packages/libs/job-runs/job-id.ts must stay strippable - no enum, no namespace, no
// parameter properties. It imports nothing and exports two plain typed constants, so it is,
// and a change that breaks that will fail here loudly rather than silently in one check.
export { canonicalJobId, JOB_ID_ALIASES } from "../../packages/libs/job-runs/job-id.ts";
