# Dependency audit triage

Measured with `npm audit` on master on 2026-12-05, with **both #414 and #415
applied: 42 findings, 0 high, 37 moderate, 5 low.** If either PR is dropped the
figure has to be redone; #414 alone leaves 51, and #415 alone leaves 43.

Everything left is blocked by a version range that a package we depend on
declares. None of it is ours to bump, and none of the fixes can be taken without
an override, a downgrade, or a wait for the parent package to release.

npm audit counts installed paths, Dependabot counts advisories per manifest, so
the two numbers never match. On this date Dependabot reported 12 (2 high, 8
moderate, 2 low); that is the same set of advisories seen per advisory instead of
per path.

## Cleared

- postcss 8.4.31: two stale, extraneous lockfile records that nothing installed.
  Removed in #414.
- file-type and the eight `@xhmikosr/*` packages: fixed by `@swc/cli` 0.8.2,
  which moves to `@xhmikosr/bin-wrapper` v14. #415.

## What is left

| Advisory | Package | Severity | Fixed in | Blocked by | Prod or dev |
| --- | --- | --- | --- | --- | --- |
| GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g | glob | moderate | 14.0.6 | jest 30.5.2 declares `glob: ^13.0.6` in jest-config, @jest/reporters and jest-runtime | dev |
| GHSA-3g3m-2fjr-6pw4 | glob | moderate | 13.0.7 | test-exclude 7.0.2 declares `glob: ^10.4.1`, which installs glob 10.5.0 | dev |
| GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 | minimatch | moderate | 11.0.1, 11.0.8 | @swc/cli 0.8.2 and fork-ts-checker-webpack-plugin 9.2.0 declare `^9`; test-exclude declares `^10.2.2`; the glob 13 that jest pulls declares `^10` | dev |
| GHSA-3924-r96c-gp9w | minimatch | low | 11.0.10 | @nx/devkit 24.1.1 pins `minimatch: 11.0.8` exactly | dev |
| GHSA-67mh-4wv8-2f99 | esbuild | moderate | 0.25.0 | our own `esbuild: ^0.19.2` | dev |
| GHSA-w5hq-g745-h8pq | uuid | moderate | 11.1.1 | imagekit 6.0.0 declares `uuid: ^8.3.2` | prod |
| GHSA-v3m3-f69x-jf25 | quill | low | no patched version published | quill 2.0.3 is the newest release | prod |

The @jest/*, jest-*, babel-jest, babel-plugin-istanbul, test-exclude and @nx/*
entries in the audit are the same six advisories (three for glob, three for
minimatch) reached through different packages, which is how they account for 38
of the 42 installed paths. The other four are esbuild, quill and the two paths
through uuid.

Two of these are worth a sentence of context:

- **esbuild** is not used by any build target in this repo. The services build
  with webpack and jest transforms with `@swc/jest`; `esbuild` is a leftover
  devDependency. Its advisory is about esbuild's own dev server, so nothing here
  can reach it. Bumping it to 0.25 or later would clear the finding and is safe
  to do whenever someone is touching the dev dependencies anyway.
- **quill** has no fix to take, and npm audit is misleading about it: it reports
  `fixAvailable: true` with nothing to upgrade to, because 2.0.3 is the newest
  release and the advisory names only that version. The advisory is an XSS in
  quill's HTML export, and the editor in `packages/ui` uses quill for input, not
  export.

## What we deliberately did not do

- **No `overrides`.** Forcing minimatch 11 inside @nx/devkit, or glob 14 inside
  jest, pins a major version those packages were not built against. A resolution
  change that no manifest records is harder to find later than a documented
  finding.
- **No downgrades of prod dependencies.** npm offers imagekit 1.5.0 as the "fix"
  for uuid and swagger-autogen 2.9.2 as the "fix" for glob. Both are major
  downgrades of packages whose API we use.
- **No lockfile regeneration.** A from-scratch resolve on 2026-12-05 lands 56
  findings including 4 high, because it re-resolves packages that the committed
  lockfile already pins past their advisories. The committed lockfile is the
  safer state and should not be regenerated to chase an audit number.

## What would clear them

A jest release that moves to glob 14, an Nx release that moves off the exact
minimatch 11.0.8 pin, imagekit on uuid 11, swagger-autogen on glob 14, and a
quill release with the export fix. Each is a `npm audit` away when it ships.
