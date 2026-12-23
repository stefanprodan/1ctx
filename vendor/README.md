# just-bash, vendored

The agent's shell is [just-bash](https://github.com/vercel-labs/just-bash)
(Apache-2.0), an emulated bash in TypeScript. We run it from source in
`vendor/just-bash/`, not from npm, because the npm package ships only
minified bundles and its commands need fixes we cannot wait for upstream
to make. This file says where it comes from, what we removed, how a
change to it is recorded and tested, and how to take a new upstream
release. Two files beside it hold the rest:

- `vendor/changes.md`: every change we made, one entry each, by area.
- `vendor/differences.md`: where our commands still answer differently
  from the tools they follow, and how jq and yq part in one engine.

## Where it comes from

| | |
|---|---|
| Upstream | `vercel-labs/just-bash`, directory `packages/just-bash` |
| Tag | `just-bash@3.6.5` |
| Kept as | a squashed `git subtree` at `vendor/just-bash`, split `790330d` |
| Resolved by | the `just-bash` entry of `paths` in `tsconfig.json`, pointing at `vendor/just-bash/src/index.ts`; Bun honours it when running, testing and compiling |
| Its packages | pinned devDependencies in our `package.json`, the versions its 3.6.5 release resolved to |

Code in `src/` and `test/` imports `just-bash` as a package. Nothing
outside `vendor/just-bash/` reaches into its files, but the unit tests
of our own modules in `test/vendor/just-bash/`.

A file system that reaches the host's disk is mounted only read-only: a
read-only `OverlayFs` may be, nothing writable (`ReadWriteFs`, a
writable `OverlayFs`).

The vendored tree is outside Biome (`biome.json`) and the structure test.
`bun check` checks the files our code imports, with our settings.

## What we removed

The trim keeps what the mount can run. Removed, with their tests:

- `src/commands/python3`, `src/commands/js-exec`, `src/commands/sqlite3`
  and `src/commands/worker-bridge`: the Python, JavaScript and SQLite
  commands, their workers and the packages they load (`sql.js`,
  `quickjs-emscripten`). Their loaders in `src/commands/registry.ts` and
  sqlite3's line in `src/commands/fuzz-flags.ts` are gone too (the
  `trim` entry).
- `src/cli`: the `just-bash` and `just-bash-shell` executables.
- `src/spec-tests`, `src/comparison-tests`, `src/agent-examples`: 20 MB
  of fixtures.
- `src/security/fuzz-runtime-bridges.test.ts`: it tests the js-exec
  polyfills, the worker bridge and sqlite3's formatters alone.
- `vendor/cpython-emscripten`, `knip.json`, `.npmignore`,
  `AGENTS.npm.md`, `vitest.comparison.config.ts` and
  `vitest.wasm.config.ts`.

## How a change is recorded

A fix to a command goes into the vendored source, with a test, never
around it in our code. A change is the unit a sync keeps or drops
together: most often one command or one area of the engine, so a new
fix to a command joins that command's entry. A change has:

- An id: a short kebab-case slug, unique and stable, such as `awk` or
  `read-utf8`. It never changes once on `main`, since markers and
  history name it.
- Markers: every hunk of the change carries `(1ctx <id>)` in a
  comment; a hunk that serves two changes lists both,
  `(1ctx read-utf8 fd-bytes)`. A new file carries one marker at its
  head. This lists the hunks of one change, wherever it sits in the
  list:

  ```sh
  grep -rnE '\(1ctx ([a-z0-9-]+ )*read-utf8[ )]' vendor/just-bash/src scripts
  ```

- An entry in `vendor/changes.md`, under the heading of its area:

  ```
  ### read-utf8: read and mapfile store UTF-8 text
  Files: `src/interpreter/builtins/read.ts`,
    `src/interpreter/builtins/mapfile.ts`
  Upstream: not reported
  Tests: `test/vendor/just-bash/read-utf8.test.ts`

  Now: what the code does now, a short paragraph wrapped at 72.

  Before: what it did before, and why that hurt.
  ```

  A change of several parts writes a bare `Now:` and `Before:`, each
  followed by a list with one item per part, the same parts in the same
  order, each led by its name in bold. `Files` are full paths from
  `vendor/just-bash/`, or `scripts/` for our own scripts. `Upstream` is
  one of `not reported`, `issue #N`, `PR #N`, `ported from #N` (an
  upstream fix we took before the sync that brings it) or
  `fixed in X.Y.Z`. `Tests` names files by full paths from the
  repository root, or says `none` and why. A change with no marker (a
  pure deletion, a test or `package.json` alone) adds `Markers: none`
  and why after `Tests`. A long field goes on in lines indented by two
  spaces.

Our tests of the changes are in `test/vendor/just-bash/`,
`fixes.test.ts` for those without a file of their own; a change to an
upstream test names that test in `Files`. A difference from the tool a
command follows that we keep goes in `vendor/differences.md`, in the
same commit as the change that makes or closes it.

`test/vendor/just-bash/changes.test.ts`, part of `make test`, holds the
two together: every id a marker names under `vendor/just-bash/src` and
`scripts/` has an entry, every entry has a marker or `Markers: none`,
every `Files` and `Tests` path exists, every marker sits in a file its
entry's `Files` lists and names an id once, the ids are unique
kebab-case, every entry has its fields in order, and no bare `(1ctx)`
marker is left.

## How the mount gives curl its network

The mount passes `fetch`, never `network`: `commandFetch()` in
`src/server/bash/credentials.ts` wraps one `createSecureFetch` for
the web snapshot and one per project credential, and picks between them
once, from the URL curl asked for. A credential's own fetch has its
prefix as the only allow-list entry, carrying the header as a
`transform`, and its methods as `allowedMethods`. The transforms alone,
all credentials as entries of one fetch, are not enough: the fetch
chooses them again at each redirect hop, so an unsigned request could
redirect into a prefix and gain its key; it checks the method once,
before the redirects, and not at all under full internet access; and a
credential left out for a missing key would let a matching request go
out unsigned. The wrapper also replaces the keys in every result and
error before curl sees them. Nothing in the vendored fetch changed for
it beyond the exports of `network-exports`.

## Its tests

`make vendor-test` (`scripts/vendor-test.sh`) runs upstream's vitest
suite under `bun test`, which accepts vitest's imports, with
`src/vitest-setup.ts` preloaded. Every file runs in a fresh global
(`--isolate`), so static state such as `ReadWriteFs`'s mutation queue
or a module mock never crosses files. `scripts/vendor-timing.ts` takes
the time out of upstream's elapsed time limits, which a busy machine
misses with nothing wrong. Locally the files run one by one;
CI's `vendor-test` job passes `ARGS=--parallel`, a process per worker. Some
tests fail upstream under Bun as well:

- the `bundle` tests: they need the built `dist/`;
- browser mode;
- the host-disk file systems `ReadWriteFs` and `OverlayFs`, among them
  `ReadWriteFs`'s hard-link tests and six of the `fuzz-*` tests: Bun's
  `fs.promises.open` makes a `FinalizationRegistry`, which the
  defense-in-depth box refuses, so a script run by `source` from
  `ReadWriteFs` is never read;
- one test of that box: Bun words one blocked global otherwise.

The tests under a `runIf` on `module.registerHooks`, which Bun lacks, are
skipped and not in the list, so three files of `src/security` run none.

Other tests fail because of the trim: the removed commands, the documents
and the fixtures; `defense-in-depth-trusted-settlement.test.ts` needs
the worker bridge we removed, and `python3.cancelled-load.test.ts`
went with python3. The fuzzers in `src/security/fuzzing` need `fast-check`,
the lifecycle tests, the `WorkerDefenseInDepth` fuzz, the two canary tests of the global surface and the
two module accessor suites `tsx`, and the browser builds `esbuild`,
which we do not install. The hygiene suites, `catch-hygiene.test.ts` and
`prototype-lookup-hygiene.test.ts`, parse the source with TypeScript's
JavaScript API, which our TypeScript 7 has not: a sync runs them by hand
against a TypeScript 5 (step 7). The module accessor suites run on
Bun as `test/vendor/just-bash/module-accessors.test.ts`. Some of upstream's diff tests expect what GNU
diffutils 3.12 does not answer, such as headers without the file's
time and exit 1 for an unknown option, and some of find's a path
unquoted where GNU findutils 4.11 quotes it.

The network browser build test needs esbuild; the DNS guarded-path
suite and the `TB3 fuzz: DNS resolution` tests need their mock of
`node:dns/promises` to reach the `guarded-fetch` package, which Bun does
not do. All fail before their tests run. The tests that depend on the machine, real DNS
and the platform's `realpath`, are skipped where they would differ
(the `suite-platform` entry).
`test/vendor/just-bash/network.test.ts` keeps the two deprecated
connector-hook rejection checks outside the upstream tree.

`vendor/just-bash-failures.txt` lists every expected failure by name,
the first error line of every test file that failed to load, since
such a file runs none of its tests, or `unhandled error` when bun
printed none, and `(errors) N`, bun's count of them, since one message
can stand for several files. `(failures) N` is bun's count of failed
tests: a crashed worker prints no `(fail)` line, and a failing hook
prints an unnamed one the list may already hold. The lines name no file
of their own:
`--parallel` prints them apart from it. A run also fails when bun's
count differs from the errors in its log. It is recorded on Linux as a
user other than root, and the same list holds on macOS. The run fails
at once when the set moves either way, a new failure or a listed one
passing, with no retry: it prints the diff and what bun said before
each new failure. After a change that fixes one, or a sync, check each
difference, then record it with `scripts/vendor-test.sh --update`, which
runs the suite twice and writes the list only when both runs agree
(`make vendor-test ARGS="--parallel --update"` takes it too).

## Syncing a new upstream release

1. Read upstream's `CHANGELOG.md` for the new tag, and the package's
   commits between the two tags, since the changelog leaves some out.
   Walk the entries of `vendor/changes.md` whose `Upstream` is neither
   `fixed in` nor `ported from`, check whether the release fixes each,
   and update the line: `fixed in X.Y.Z` where it does, `issue #N` or
   `PR #N` where one is open. For an entry `ported from #N`, check that
   the release has #N. Each `fixed in X.Y.Z` and each `ported from` the
   release has is a change to drop for theirs in step 4.
2. Recreate the split the last sync recorded. The squash commit names it
   in its `git-subtree-split:` line, but that commit lives only in the
   clone that made it, and `git subtree merge` needs it. Splitting the
   same tag from a depth-1 clone gives the same commit again:

   ```sh
   git log -1 --grep='^git-subtree-dir: vendor/just-bash$' --format=%B
   git clone --depth 1 --branch just-bash@3.6.5 \
     https://github.com/vercel-labs/just-bash /tmp/just-bash-old
   git -C /tmp/just-bash-old subtree split --prefix=packages/just-bash -b vendor
   git fetch /tmp/just-bash-old vendor
   git cat-file -t <the git-subtree-split sha>   # commit
   ```

   Use the tag in "Where it comes from", the one being replaced.
3. Split the new release the same way and merge it into the subtree, on
   a branch:

   ```sh
   git clone --depth 1 --branch just-bash@X.Y.Z \
     https://github.com/vercel-labs/just-bash /tmp/just-bash-new
   git -C /tmp/just-bash-new subtree split --prefix=packages/just-bash -b vendor
   git fetch /tmp/just-bash-new vendor
   git subtree merge --prefix=vendor/just-bash --squash FETCH_HEAD \
     -m "build: sync just-bash X.Y.Z"
   ```

   The merge is three-way against the last squash, so our marked
   changes carry over where upstream did not touch the same lines. What
   to expect:
   - a file we removed that upstream changed is a modify/delete conflict;
   - a new file in a removed directory comes back;
   - our changes are conflicts only where upstream edited the same
     lines, and the marker in a conflict hunk names the entry to read
     before resolving it.

4. Trim again: `git rm -rf` every path in "What we removed" that came
   back, and remove any new loader for them from
   `src/commands/registry.ts`. Resolve the other conflicts, keeping each
   change unless step 1 found upstream fixed it. For a change upstream
   fixed, the grep in "How a change is recorded", with its id, lists
   every hunk to drop for upstream's side. A hunk whose marker also
   names another change stays; remove only the id. Then delete the
   entry and the tests that pinned ours, and move what still differs
   into `vendor/differences.md`. When upstream fixes one part of a
   change of several parts, the id lists the hunks to read, the part's
   item says which of them to drop, and only that item goes.
5. Match the packages: compare `vendor/just-bash/package.json`
   `dependencies` with our pins, and move each to the version upstream's
   range resolves to. A package new to upstream needs the user's go-ahead.
   A package moved here that `patches/` patches gets its patch checked:
   dropped when the new version fixes the bug, regenerated otherwise.
6. Update the tag and split in this file, the `Files` of each entry
   whose files moved, and each section of `vendor/differences.md` the
   release changed, before the checks: `changes.test.ts` reads the
   `Files` paths.
7. Check it:

   ```sh
   bun install --ignore-scripts
   make lint && make test && make vendor-test
   make build && make smoke
   ```

   For every line `make vendor-test` reports, decide whether it is Bun,
   the trim, an upstream test the recorded tool contradicts, or a real
   regression; fix a regression, then `--update`.
   `make test` runs `changes.test.ts`, which fails on a marker left
   without its entry or an entry left without its markers.
   The hygiene suites hold our own files to upstream's rules: a catch
   rethrows a fatal error (`rethrowFatalExecutionError`) or says why not
   (`// leaf-catch: reason`), and a lookup table has no prototype. Run
   them with `typescript` mocked to a 5.x copy, from outside the tree.
   A new command upstream added is off until `KNOWLEDGE_COMMANDS` in
   `src/server/bash/commands.ts` names it.

# openshell-sdk, vendored

The sandbox shell talks to an OpenShell gateway through OpenShell's
TypeScript SDK (Apache-2.0), Connect-ES gRPC over `node:http2`. We run
it from source in `vendor/openshell-sdk/`, because it is published only
to GitHub Packages, which needs a token to install, and its tag ships
no generated stubs. We have not changed its code.

## Where it comes from

| | |
|---|---|
| Upstream | `NVIDIA/OpenShell`, directory `sdk/typescript`, and four files of `proto/` |
| Tag | `v0.1.9` |
| Kept as | a plain copy: `src/`, `package.json`, `README.md`, `tsconfig.json` and its `.license`, the protos in `proto/`, the stubs in `src/gen/`, our `buf.gen.yaml` |
| Resolved by | the `openshell-sdk` and `openshell-sdk/raw` entries of `paths` in `tsconfig.json`, pointing at `src/index.ts` and `src/raw.ts` |
| Its packages | `@bufbuild/protobuf`, `@connectrpc/connect` and `@connectrpc/connect-node`, pinned devDependencies in our `package.json`; `@bufbuild/buf` and `@bufbuild/protoc-gen-es` only regenerate the stubs |

Only `src/server/sandbox/` imports `openshell-sdk` or its three
packages: `PACKAGE_OWNERS` in `test/structure.ts` holds it, with the
fixture `package-outside-owner`. The tree is outside Biome and the
structure test, as just-bash is; `bun check` checks the files our code
imports, with our settings, and they pass them unchanged.
`LICENSE` is the Apache-2.0 text, and `THIRD_PARTY_LICENSES.md` names
the copy.

## What we removed

- `src/*.test.ts` (client, errors, oidc, providers, raw, routing,
  transport), `vitest.config.ts` and `e2e/`: upstream's vitest suite and
  its end-to-end script, which need vitest and a gateway.
- `biome.json`, `tsconfig.build.json` (each with its `.license`) and
  `package-lock.json`: its own lint, build and npm lock.
- `.gitignore`: it ignores `src/gen/`, which we keep.
- From `proto/`, every file but `openshell.proto`, `sandbox.proto`,
  `datamodel.proto` and `options.proto`, the closure the SDK generates
  from.

`src/oidc.ts` stays: it needs only `node:net`.

## The stubs

`src/gen/` is generated, never edited. `buf.gen.yaml` is upstream's
with its paths moved to this layout (the `1ctx:` comment in it). It
reads the four protos and googleapis' `google/rpc/error_details.proto`
from buf.build at a pinned commit, so a regeneration needs the network;
nothing in the build or the tests runs it. `@bufbuild/buf` runs without
its install script: Bun installs its platform binary as an optional
dependency. To regenerate:

```sh
cd vendor/openshell-sdk && ../../node_modules/.bin/buf generate
```

It must leave `git status` clean on an unchanged tag.

## Taking a new release

1. Read the release's notes and the commits under `sdk/typescript` and
   `proto/` between the two tags.
2. Clone the tag, copy `sdk/typescript/src/` over `src/` without its
   tests, and the four protos over `proto/`. A new proto the SDK's
   `buf.gen.yaml` lists comes too, with a line in its `paths`; compare
   upstream's template with ours for anything else.
3. Regenerate the stubs, as above.
4. Match the packages: move each pin to the version upstream's
   `package.json` range resolves to, and `@bufbuild/buf` and
   `@bufbuild/protoc-gen-es` to theirs. A package new to upstream needs
   the user's go-ahead.
5. Update the tag here and in `THIRD_PARTY_LICENSES.md`, then check it:

   ```sh
   bun install --ignore-scripts
   make lint && make test
   make build && make smoke
   ```
