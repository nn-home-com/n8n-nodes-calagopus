# Contributing

Thanks for helping improve the Calagopus node. Bug reports, endpoint requests and pull requests are welcome.

## Setup

Requirements: Node.js 22 or later and npm.

```bash
git clone https://github.com/nn-home-com/n8n-nodes-calagopus.git
cd n8n-nodes-calagopus
npm install
npm run dev
```

`npm run dev` starts a local n8n instance with the node loaded and rebuilds on change.

Before opening a pull request, make sure these pass:

```bash
npm run lint
npm run build
npm test
```

## Project layout

| Path | Purpose |
| --- | --- |
| `credentials/CalagopusApi.credentials.ts` | Credential type (panel URL and API token) |
| `nodes/Calagopus/operations.ts` | Operation table, path parameters and node properties |
| `nodes/Calagopus/Calagopus.node.ts` | Request execution: path, query, body and response handling |
| `scripts/api-coverage.mjs` | Compares the operation table with the routes of a panel checkout |
| `scripts/api-drift-report.mjs`, `scripts/api-drift-issue.mjs` | Build the API drift report and keep the drift issue up to date |
| `scripts/panel-routes.mjs` | Reads the routes of a panel checkout, shared by the scripts above |
| `test/` | Unit tests, run against the compiled output in `dist/` |

## Adding or changing operations

Operations are declared in `nodes/Calagopus/operations.ts`, one `op()` call per endpoint:

```ts
op(
	'serverBackups', // resource value
	'Server Backups', // resource display name
	'Restore', // operation display name
	'serverBackups.restore', // operation value: <resource>.<camelCaseName>
	'POST',
	'/api/client/servers/{serverUuid}/backups/{backupUuid}/restore',
	'Restore a backup', // shown as description and action
	['serverUuid', 'backupUuid'], // every {placeholder} in the path
),
```

An optional last argument changes request and response handling:

| Option | Default | Use for |
| --- | --- | --- |
| `hasBody` | `true` except for GET and DELETE | DELETE endpoints that take a body |
| `body: 'raw'` | `'json'` | Endpoints that read a plain text body |
| `body: 'binary'` | `'json'` | Endpoints that stream an uploaded file |
| `response: 'binary'` | `'json'` | Endpoints that return a file download |

Conventions:

- Place the operation in its resource block. New resources go in alphabetically.
- Use the panel's naming: `Get`, `Get Many`, `Create`, `Update`, `Delete`, `Duplicate`. Name actions on sub-resources after the target, for example `Get Egg Variables` or `Create Mount Link`.
- Write descriptions in sentence case without a trailing period.
- A new path parameter needs an entry in the `IdentifierName` union and in `identifierLabels`. The tests fail if one is missing.
- Add dedicated input fields only for frequently used, stable payloads. Everything else is covered by Body JSON. Structured fields are mapped in `buildStructuredBody()` in `Calagopus.node.ts`.

### Checking against the panel

The panel version the node is verified against is set in `package.json` under `calagopus.panelVersion`. CI checks out that release and fails if any operation points to a route that does not exist there.

To see which panel routes are not covered yet:

```bash
git clone --depth 1 --branch release-<version> https://github.com/calagopus/panel.git ../panel
npm run build
npm run api:coverage -- ../panel --strict
```

The report lists panel routes without an operation and operations without a panel route. When you update the node for a new panel release, bump `calagopus.panelVersion` in the same pull request.

### API drift issue

The [API drift workflow](.github/workflows/api-drift.yml) runs every Monday and after every change to the operations on `main`. It compares the node with each panel release since the supported one and keeps one issue with the label `api-drift` up to date:

- It opens the issue when the latest panel release has routes without an operation, or when an operation points to a route that was removed (label `breaking`).
- The issue lists the missing routes by the release that introduced them, with the required permission, query parameters and a link to the handler, and suggests `op()` calls for `operations.ts`.
- When a new panel release adds routes, or routes get covered, it comments on the issue. Otherwise it only updates the body.
- It closes the issue once every route is covered.

Drift does not fail the workflow; a failed run means the check itself broke. To preview the issue locally, pass the supported release and every newer one, oldest first:

```bash
npm run build
node scripts/api-drift-report.mjs --out .drift --release release-1.2.11=../panel
```

This writes `.drift/report.json` and the issue body to `.drift/issue.md`.

## Commits and pull requests

- Keep pull requests focused on one change.
- Write commit messages in the imperative mood, such as "Add server firewall operations". The changelog is generated from them.
- Add or update tests when you change request handling in `Calagopus.node.ts`.

## Releasing

Maintainers release from `main`:

```bash
npm run release
```

This runs the n8n release flow: it bumps the version, updates `CHANGELOG.md`, commits, tags, pushes and creates a GitHub release. The tag triggers the publish workflow, which publishes to npm with provenance using trusted publishing.
