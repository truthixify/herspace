# HerSpace

HerSpace is a personal cycle, pregnancy and everyday care companion designed for one private Fly.io Sprite per person. Its local Node.js service stores the user's history in SQLite. The [specification](docs/spec.md) describes the full design.

## Development

Use Node.js 24 or later, npm and Make. Run `make setup` to install locked dependencies, `make dev` to work with the watch runner, and `make ci` for formatting checks, strict type checking, tests and the production build. Run a single suite with `make test TEST=test/storage.test.ts`.

The store opens `./data/herspace.db` by default. On a Sprite, set `HERSPACE_DB_PATH=/data/herspace.db`. Keep the database private and outside the web root. Preview mode is the default. Live configuration accepts connector identifiers and a model name. Keep provider credentials out of the service environment and disk.

HerSpace supports tracking and preparing questions for a clinician. It does not diagnose or prescribe medication.
