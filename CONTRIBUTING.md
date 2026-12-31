# Contributing

## Scope

This repository is an MCP server for Scryfall-backed Magic: The Gathering workflows. Contributions should improve correctness, Scryfall compliance, maintainability, or developer ergonomics without expanding the project into unrelated MTG tooling.

## Development setup

1. Check the [Node.js prerequisites](README.md#quick-start) and install dependencies with `npm install`.
2. Copy `.env.example` to `.env` only if you need [configuration overrides](README.md#configuration). Explicit process environment variables take precedence.
3. Start stdio development with `npm run dev` or follow the [local HTTP smoke test](README.md#local-http-smoke-test).
4. Before opening a pull request, run these checks in a separate terminal.
   - `npm run lint`
   - `npm run type-check`
   - `npm test`
   - `npm run test:coverage`

Lint rejects warnings. Type checking covers source and tests without emitting files.
Tests capture warning, error and fatal logs. Declare expected diagnostics with
`expectLog` from `tests/helpers/expected-logs.ts`. Missing or unexpected diagnostics fail the test.

## Project expectations

- Keep TypeScript strict and avoid `any`.
- Use the existing `ScryfallClient`, rate limiting, and cache layers instead of bypassing them.
- Prefer focused changes over large speculative refactors.
- Use Pino logging instead of `console`.
- Preserve or improve Scryfall API compliance.

## Tests

- Add or update Vitest coverage for behavior changes.
- Keep tests in `tests/**/*.test.ts`.
- If a change affects tool contracts, include both success and failure-path coverage.
- Run `npm run test:watch` to rerun affected tests as you edit.

### Optional Vitest UI

`npm run test:ui` requires [`@vitest/ui`](https://vitest.dev/guide/ui.html) at the installed Vitest version. The default install omits it. Vitest may offer to install it on first use. To try it locally without saving a dependency, run these commands in a POSIX shell.

```bash
vitest_version=$(node -p "require('vitest/package.json').version")
npm install --no-save "@vitest/ui@$vitest_version"
npm run test:ui
```

## Updating the bundled rules

1. Download the English Comprehensive Rules text from the [Wizards rules page](https://magic.wizards.com/en/rules). Replace `mtgrules.txt` at the repository root. Preserve the effective-date header and use UTF-8 with LF line endings.
2. Compare the header with the previous edition. Update the [date assertions for matches and empty results](tests/query-rules-regressions.test.ts) to the verified effective date. Check for renumbered rules in the examples and tests.
3. If a format rule changes eligibility, update the validator and its regression cases in the same change.
4. Run `npm test -- tests/query-rules-regressions.test.ts`. Restart the server to reload the file, then use [`query_rules`](TOOLS.md#query_rules) to check a new or changed rule and the reported `effective_date`.

## Performance guardrails

- For large cached payloads, avoid `JSON.stringify()` as a hot-path size estimator. Prefer explicit size hints or cheap approximate sizing.
- Cache keys must include every input that can change returned data, ordering, pagination, or upstream request parameters.
- Backoff and retry timing should have one owner. Avoid sleeping in both the failing request path and the next-request scheduling path.
- Cache hits should avoid structural mutations unless a benchmark shows they are necessary.
- If a heuristic assumes concurrency, verify it matches the actual scheduler and rate limiter.
- For large remote JSON payloads, prefer streamed processing over full in-memory materialization when the response shape allows it.
- Use TDD for performance-sensitive refactors: write a characterization test first, then refactor under that test.

## Pull requests

- Use a clear summary that explains the user-visible or maintainer-visible change.
- Link related issues when applicable.
- Mention any compliance, caching, or rate-limiting implications.
- Include representative examples when tool output changes.

## Documentation

- Update [the README](README.md) and [.env.example](.env.example) when setup or configuration changes.
- Keep [the tool reference](TOOLS.md) and the descriptions in `tools/list` aligned with inputs, results and error behavior.
- Keep internal planning artifacts and AI-assistant instruction files out of the public repository.
