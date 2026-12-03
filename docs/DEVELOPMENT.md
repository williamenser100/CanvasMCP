# Development

## Run from source

Use Node 24 or newer (`nvm use` reads `.nvmrc`).

```sh
npm ci
cp -n .env.example .env && chmod 600 .env
```

Put your Canvas token after `CANVAS_ACCESS_TOKEN=` in `.env`.
Everything else is optional; see the [reference](REFERENCE.md#configuration).
Git ignores `.env`.

```sh
npm run check:canvas   # token and course count, no course text printed
npm run check:mcp      # full MCP round trip through the stdio server
npm run check:mcp -- 64209 10   # also read lecture 10 of course 64209
npm run mcp            # run the server on stdio from source
npm run setup          # run the setup wizard from source
```

A manually started stdio server waits for a client on stdin; `Ctrl-C` stops it.
To point Claude Desktop at a source checkout, run `npm run build` and use your absolute Node path (`node -p process.execPath`) with `args: ["<checkout>/dist/src/cli.js"]`.

## Checks

```sh
npm run check            # typecheck, lint, tests (no network, no credentials)
npm run smoke:package    # pack, install the tarball in an empty project, talk MCP to it
npm run bundle           # build dist/kth-canvas-mcp-<version>.mcpb and smoke-test it unpacked
```

The smoke tests run without a token and check that the server explains how to add one.
With `CANVAS_ACCESS_TOKEN` set they also list real courses, and with `SMOKE_LECTURE="<course_id> <lecture_number>"` they also read lecture PDFs.
CI runs the checks and the package smoke test on macOS, Windows and Linux, and builds the bundle.

## How it is distributed

- **Claude Desktop bundle** (`bundle/manifest.json`, `scripts/build-bundle.ts`): Claude Desktop runs it with its own built-in Node, so students install nothing else. The token is a `sensitive` user setting kept in the OS keychain. The bundle leaves out optional dependencies (pdf.js's native `@napi-rs/canvas`, used only for rendering) so one file works on macOS and Windows.
- **npm package** `kth-canvas-mcp`: `npx kth-canvas-mcp` runs the server; `npx kth-canvas-mcp setup` checks a token and registers the server with Claude Desktop and Claude Code.

Storage uses the built-in `node:sqlite` with FTS5, so there are no native modules to compile.

## Releasing

1. Bump `version` in both `package.json` and `bundle/manifest.json` (a test fails if they differ).
2. Commit, then tag and push: `git tag v0.3.0 && git push origin v0.3.0`.
3. The Release workflow runs the checks and creates a GitHub Release with the `.mcpb` attached.
   If npm publishing is turned on, it then publishes the package to npm.

To turn on npm publishing:

- Publish once by hand (`npm login`, then `npm publish --access public`), because npm can only set up trusted publishing for a package that exists.
- On npmjs.com, add this repository's `release.yml` workflow as a trusted publisher for `kth-canvas-mcp`, or add an `NPM_TOKEN` repository secret.
- Set the repository variable `NPM_PUBLISH` to `true` (Settings > Secrets and variables > Actions > Variables).

Until the package is on npm, `npx kth-canvas-mcp` does not work, but the Claude Desktop bundle does.

## Layout

```text
src/cli.ts          kth-canvas-mcp command: server or setup
src/setup.ts        interactive token check and client registration
src/paths.ts        per-user data folder and package version
src/config.ts       shared Canvas configuration
src/canvas/         read-only API client and safe downloads
src/ingestion/      discovery, sync orchestration, document extraction
src/storage/        SQLite cache, full-text index, sync state
src/retrieval/      deadline windows and lecture matching
src/mcp/            MCP tools, resources, startup, stdio/HTTP
bundle/             Claude Desktop bundle manifest
assets/             bundle icon (SVG source and PNG)
scripts/            connectivity check, bundle build, smoke tests
tests/              synthetic fixtures and regression tests
```
