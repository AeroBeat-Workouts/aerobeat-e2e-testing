# aerobeat-e2e-testing

End-to-end acceptance tests for the AeroBeat generative map service.

## Why this repo exists

Generated map packages must be proven through AeroBeat's **own** intake and converter, not
through a JSON shape check. A hand-rolled structure check passed archives that intake then
rejected, which cost a failed delivery and a confused playtest. Every artifact this project
produces is gated here instead.

The repo is built alongside the service rather than after it, so the acceptance rules and the
error codes are encoded while the behaviour is designed rather than retrofitted.

## Suites

| Command | What it proves | Cost |
|---|---|---|
| `npm run test:unit` | Error taxonomy, admission rules, package layout | Milliseconds, no network |
| `npm run test:e2e` | Real provider archives through real intake and converter | ~30s, network |
| `npm test` | Both | |

## The error taxonomy is a contract

`src/error-codes.js` is authoritative. Clients branch on these strings, so adding a code is a
deliberate act and renaming one is a breaking change. Every code has a test asserting it is
well-formed, and unit tests pin the HTTP statuses and retryability semantics.

Codes emitted by AeroBeat's vendor layer (`archive`, `unsupported`) are mapped onto the published
taxonomy in `src/oracle.js` so clients only ever see one stable set of strings.

## Fixtures are fetched, not committed

BeatSaver archives contain third-party audio. Committing them would be redistribution, so
`src/fixtures.js` fetches by map id and caches locally under `.fixtures-cache/` (gitignored).
The sample is deliberately five maps, enough to prove plumbing before any stress work.

Note: the checked-in sample ids are real, live BeatSaver keys. Two candidate ids in the first
draft were invented and returned 404 - worth knowing that map ids must be verified, not guessed.

## Dependencies on sibling repos

The e2e suite resolves sibling AeroBeat repos at runtime rather than vendoring them, so it always
exercises whatever version is checked out:

- `aerobeat-web-vendor-beatsaver` - real archive intake (`inspectBeatSaverArchive`)
- `aerobeat-web-content-authoring` - real conversion (`measure-chart.mjs`)

Both need their own `npm install`. Two practical gotchas already paid for:

- `measure-chart.mjs` requires the chart named `ExpertStandard.dat` with a sibling lowercase
  `info.dat`, in its own directory. That is a harness staging requirement, not a chart property.
- Archives do not uniformly name difficulties `ExpertStandard.dat` - older maps use `Expert.dat`.
  Read the filenames `Info.dat` declares rather than assuming a convention.

## Not yet covered

These are planned as the service reaches them, in this order:

1. Generation pipeline end to end (bsgen run producing an importable package)
2. Queue behaviour: enqueue, claim, lease expiry, fencing
3. Queue prioritization across tiers
4. Multi-account tier interaction under load
5. Cache hit/miss and `input_stale` detection
6. Stress runs at a few hundred maps

## License

The code is [MIT](LICENSE), Copyright (c) 2026 Gambit Games LLC.

Third-party files keep their own licenses:

- test fixtures are fetched at run time, not committed; they keep their own owners' terms.

AeroBeat, the AeroBeat logo and AeroBeat art are trademarks of Gambit Games LLC. The open-source license covers the code only and grants no right to use the AeroBeat name or branding; forks must use a different name.
