# cycling-ble: notes for coding agents

A public npm library for reading cycling sensors over Web Bluetooth. The README is the API
reference, and its Development section covers setup, tests and releases. This repository is public:
keep plans, private notes and personal details out of it.

## Verify

```sh
source ~/.nvm/nvm.sh && nvm exec --silent $(cat .nvmrc) pnpm run check
```

That covers types, lint, formatting, coverage, release-script tests, the build and the packed package.
Nothing on GitHub checks a push, so the `pre-push` hook runs it too. Never use `--no-verify`. In a new
clone, run `git config core.hooksPath .githooks` first.

## Rules

- No runtime dependencies, and read-only: the library never writes to a GATT characteristic.
- Node runs the TypeScript by stripping types, so use only syntax that can be erased: no enums or
  parameter properties. Imports in `src/` end in `.js`.
- Parsers follow the Bluetooth specification, and their tests build packets byte by byte from it.
- Don't list a sensor as tested unless someone has ridden with it.
- A change users can notice gets a line under `## [Unreleased]` in `CHANGELOG.md`, and in the README
  if the API changes.
- `minimumReleaseAge` in `pnpm-workspace.yaml` hides versions younger than 24 hours. Wait it out;
  don't add exceptions.
- `@types/node` stays on the same major version as `.nvmrc`.
- Don't add CI workflows. `release.yml` is the only one, on purpose.

## Releases

Only the Release workflow publishes, and only when the owner asks for that release. `npm publish`
fails here by design. Afterwards, run `git pull --ff-only`: the workflow pushes a commit and a tag.
