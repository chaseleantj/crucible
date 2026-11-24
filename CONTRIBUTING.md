# Contributing

Crucible runs agents in Linux guests through Harbor and Apple Container on Apple silicon Macs with macOS 26+. Provider credentials stay in the host broker. You need Node 24+; runtime setup also needs Python 3.12+.

## Set up and run the checks

```sh
npm ci
npm run check        # type-check the CLI and the tests
npm run build        # the CLI to dist/src
npm test             # rebuilds the CLI, then runs the default TypeScript suite
```

The tests do not start agent sessions, read your keychain, or read your `~/.config/crucible/config.yaml`. A few skip themselves when something is missing:

- the capture tests, which picture pages in a browser, skip when Playwright's Chromium is not installed (`npm run setup:browsers`; CI runs it);
- tests that exercise a real Harbor guest require `npm run setup:runtime`; ordinary unit tests use fake transports and make no model calls.

The optional Codex compatibility test lives in `test/integration/`. It checks MCP configuration parsing against the `codex` executable on your PATH without starting an agent session. Run it when changing the Codex adapter or checking a new CLI version:

```sh
npm run test:codex
```

This command requires an installed Codex CLI and fails if it is missing. It is separate from `npm test` and CI so the default suite does not depend on a local agent installation.

Run the Python worker and relay tests with Python 3.12+. They use the standard library and fake guest transports, so they need no runtime installation. The relay test needs local loopback sockets:

```sh
python3 -B -m unittest discover -s runtime -p 'test_*.py'
```

CI runs the TypeScript and Python suites, including browser tests.

## Where tests belong

Keep tests beside others for the behavior they protect: configuration in `config.test.ts`, frozen context in `prepare.test.ts`, adapter preparation in `adapters.test.ts`, and run lifecycle in `runner.test.ts`. Archive, reporting, scoring, capture, and state each have their own suites.

`cli.test.ts` runs the command itself: parsing, help, run lookup, and the commands that read results. `term.test.ts` tests terminal formatting, `status.test.ts` the live view, and `store.test.ts` archive discovery and deletion.

`test/support/` holds shared fixtures. Use `tempDirectory(t)` and `setEnvironment(t, values)` so cleanup runs even when assertions fail. Register server and broker cleanup as soon as they are created. Keep scenario-specific inputs and expected values in the test; browser tests should wait for observable state.

To run one suite after building:

```sh
CRUCIBLE_CONFIG=/dev/null node --test dist/test/adapters.test.js
```

## Pull requests

Keep changes small and focused, and make sure `npm run check`, `npm run build`, and `npm test` pass. If you change the experiment format, update `docs/experiments.md` and `example.yaml` in the same change.
