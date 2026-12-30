# Contributing to Strand

Thanks for the interest. Strand is small enough that a few guidelines go a
long way.

## Before proposing architectural changes

Open an issue first. Several non-obvious calls (3-kind derived-edge taxonomy,
manual-vs-derived epistemic separation, owner-centric graph star, local-first
URL validation) are intentional. `ISC-N` labels in the tests and scripts are
IDs from the maintainer's private planning notes.

## Local development

```bash
bun install
bun run db:migrate
bun dev
```

## Running the test suite

Unit + query tests:

```bash
bun test
```

No LinkedIn data needed. A preload (`test/preload.ts`, wired in `bunfig.toml`)
seeds a throwaway SQLite DB from a synthetic export
(`test/fixtures/synthetic-export.ts`) — invented people, companies and messages
with hand-computed expected facts in `FIXTURE`. Your `data/strand.db` is never
touched. Optional real-data runs:

```bash
STRAND_REAL_EXPORT=/path/to/export.zip bun test   # also parse your real export
STRAND_DB_PATH=data/strand.db bun test             # query suites against your DB
```

Type-check:

```bash
bun run typecheck
```

Integration probes (require a running `bun dev` at `localhost:3000`):

```bash
bun run scripts/verify-w3.ts   # browse + manual edges
bun run scripts/verify-w4.ts   # derived edges + synthesised positions
bun run scripts/verify-w5.ts   # /queries/at-company + bookmarks
bun run scripts/verify-w5b.ts  # /queries/worked-with + by-year + reach
bun run scripts/verify-w6.ts   # /graph
```

The integration probes use Playwright. One-time per machine:

```bash
bun x playwright install firefox
```

A PR that adds or changes a feature should add a verification probe to the
relevant `verify-w*.ts`. The goal is that every claim is testable from the CLI.

## Pull request conventions

- One change per PR; small is better than complete.
- The PR description should say what behaviour changes and how you checked it.
- Branch names: `wN-<slug>` for feature weeks, `fix/<slug>` for fixes,
  `doc/<slug>` for docs.
- Commits use short imperative subjects (`W4: derive shared-employer edges`,
  `fix: parser handles null connected_at`).

## Schema changes

Schema migrations live in `drizzle/NNNN_<slug>.sql`. Generate with:

```bash
bun run db:generate    # diffs schema.ts against the last snapshot
```

Then check the generated SQL, edit if needed, and update
`drizzle/meta/_journal.json` + `drizzle/meta/NNNN_snapshot.json` so the
runtime migrator picks the new migration up. Confirm idempotency by running
`bun run db:migrate` twice — the second invocation must be a no-op.

## Privacy invariants

Strand is local-first. Any PR that adds an outbound network call (analytics,
telemetry, third-party API, font CDN, anything that talks to a host that
isn't the user's own machine) must explain why in the PR description.
The default is no.

## License

MIT — see [LICENSE](LICENSE). By contributing, you agree your contribution
is licensed under the same terms.
