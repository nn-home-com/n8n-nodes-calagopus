#!/usr/bin/env node
// Builds the API drift report: which routes of the latest Calagopus Panel
// release have no operation yet, in which release they appeared, and which
// operations point to routes that no longer exist.
//
// Pass the supported release and every newer one, oldest first. The last one
// is the release the node is compared with.
//
// Usage:
//   node scripts/api-drift-report.mjs --out <dir> --release <tag>=<checkout> [--release ...]
//
// Writes <dir>/report.json and <dir>/issue.md (the issue body).
//
// Exit codes:
//   0  report written, with or without drift
//   64 invalid usage

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
	byPath,
	collectRoutes,
	compare,
	loadOperations,
	normalize,
	supportedPanelVersion,
} from './panel-routes.mjs';

export const PANEL_REPOSITORY = 'calagopus/panel';
export const STATE_MARKER = 'api-drift-state';

const ACRONYMS = new Map([
	['api', 'API'],
	['dns', 'DNS'],
	['id', 'ID'],
	['ids', 'IDs'],
	['ip', 'IP'],
	['ips', 'IPs'],
	['oauth', 'OAuth'],
	['sftp', 'SFTP'],
	['sqlite', 'SQLite'],
	['ssh', 'SSH'],
	['url', 'URL'],
]);

const ACTIONS = new Set([
	'abort',
	'cancel',
	'deploy',
	'duplicate',
	'export',
	'import',
	'install',
	'lock',
	'query',
	'reassign',
	'reinstall',
	'reset',
	'restore',
	'retry',
	'return',
	'rotate',
	'search',
	'suspend',
	'sync',
	'test',
	'transfer',
	'trigger',
	'unlock',
	'unsuspend',
	'upgrade',
	'verify',
]);

const words = (segment) => segment.split(/[-_]/).filter(Boolean);
const title = (segment) =>
	words(segment)
		.map((word) => ACRONYMS.get(word) ?? word[0].toUpperCase() + word.slice(1))
		.join(' ');
const camel = (text) =>
	text
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((word) => (/^[A-Z0-9]+s?$/.test(word) ? word.toLowerCase() : word))
		.map((word, index) =>
			index === 0 ? word[0].toLowerCase() + word.slice(1) : word[0].toUpperCase() + word.slice(1),
		)
		.join('');
const singular = (word) =>
	word.replace(/(ches|shes|sses|xes)$/, (end) => end.slice(0, -2)).replace(/([^s])s$/, '$1');
const isParam = (segment) => /^\{.+\}$/.test(segment);
const paramName = (segment) => segment.slice(1, -1);

/** Number of leading path segments two routes share, treating all parameters as equal. */
function sharedSegments(a, b) {
	let count = 0;
	while (
		count < a.length &&
		count < b.length &&
		(a[count] === b[count] || (isParam(a[count]) && isParam(b[count])))
	) {
		count++;
	}
	return count;
}

/** Suggests a display name for an operation on `segments`. */
function suggestName(method, segments) {
	const last = segments.at(-1);
	const statics = segments.filter((segment) => !isParam(segment));

	// `/crashes/{crash}` -> "Crash", `/trash/{entry}` -> "Trash Entry"
	const objectOf = (collectionSegment, param) => {
		const collection = singular(collectionSegment ?? '');
		const name = paramName(param).replace(/_(uuid|id)$/, '');
		return collection === name ? title(collection) : `${title(collection)} ${title(name)}`;
	};

	if (isParam(last)) {
		const object = objectOf(statics.at(-1), last);
		return `${{ GET: 'Get', DELETE: 'Delete', PATCH: 'Update', PUT: 'Update' }[method] ?? title(method.toLowerCase())} ${object}`;
	}

	if (method !== 'GET' && ACTIONS.has(last)) {
		// `/runs/{run}/cancel` -> "Cancel Run", `/allocations/reassign` -> "Reassign Allocations"
		const before = segments.at(-2);
		const object = before
			? isParam(before)
				? objectOf(segments.at(-3), before)
				: title(before)
			: '';
		return `${title(last)} ${object}`.trim();
	}

	return `${{ GET: 'Get', DELETE: 'Delete', PATCH: 'Update', PUT: 'Update', POST: 'Create' }[method]} ${title(last)}`;
}

/**
 * Suggests an `op()` call for a missing route, based on the existing operation
 * whose path is most similar.
 */
export function suggestOperation(route, info, operations) {
	const [method, path] = route.split(' ');
	const segments = path.split('/');

	let best;
	let bestShared = -1;
	for (const operation of operations) {
		const candidate = operation.path.split('/');
		const shared = sharedSegments(segments, candidate);
		// Prefer the closest match, then the operation with the fewest extra segments.
		if (
			shared > bestShared ||
			(shared === bestShared && candidate.length < best.path.split('/').length)
		) {
			best = operation;
			bestShared = shared;
		}
	}

	const identifiers = [];
	const newIdentifiers = [];
	const opPath = segments
		.map((segment, index) => {
			if (!isParam(segment)) return segment;

			// Reuse the identifier of an existing operation with the same path up to here.
			const known = operations
				.map((operation) => operation.path.split('/'))
				.find(
					(candidate) =>
						isParam(candidate[index] ?? '') &&
						sharedSegments(segments.slice(0, index + 1), candidate.slice(0, index + 1)) ===
							index + 1,
				);
			let identifier = known ? paramName(known[index]) : undefined;

			if (!identifier) {
				const name = paramName(segment);
				const type = info.pathParams?.[name] ?? '';
				// `/crashes/{crash}` -> crashId, `/trash/{entry}` -> trashEntryUuid
				const collection = singular(segments[index - 1] ?? '');
				const base = camel(collection && collection !== name ? `${collection}_${name}` : name);
				identifier = `${base}${/uuid/i.test(type) ? 'Uuid' : 'Id'}`;
				newIdentifiers.push(identifier);
			}

			identifiers.push(identifier);
			return `{${identifier}}`;
		})
		.join('/');

	const name = suggestName(method, segments);
	const value = `${best.resource}.${camel(name)}`;
	const options = method === 'DELETE' && info.body ? ', { hasBody: true }' : '';
	const ids = identifiers.length > 0 ? `, [${identifiers.map((id) => `'${id}'`).join(', ')}]` : '';
	const code = `op('${best.resource}', '${best.resourceName}', '${name}', '${value}', '${method}', '${opPath}', 'TODO: describe'${ids}${options}),`;

	return {
		resource: best.resource,
		resourceName: best.resourceName,
		name,
		value,
		newIdentifiers,
		code,
	};
}

const releaseUrl = (tag) => `https://github.com/${PANEL_REPOSITORY}/releases/tag/${tag}`;
const sourceUrl = (tag, info) =>
	info.file
		? `https://github.com/${PANEL_REPOSITORY}/blob/${tag}/${info.file}#L${info.line}`
		: undefined;
const versionOf = (tag) => tag.replace(/^release-/, '');
const plural = (count, word, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;

/**
 * Compares the operations with a series of panel releases.
 *
 * `releases` is a list of `{ tag, routes }`, oldest first, where `routes` is
 * the map returned by `collectRoutes()`.
 */
export function buildReport({ releases, operations, supported, unresolved = [] }) {
	const latest = releases.at(-1);
	const result = compare(latest.routes, operations);
	const keysByRelease = releases.map(({ routes }) => new Set([...routes.keys()].map(normalize)));

	const missing = result.missing.map((route) => {
		const key = normalize(route);
		const index = keysByRelease.findIndex((keys) => keys.has(key));
		const info = latest.routes.get(route);
		return {
			route,
			introducedIn: index > 0 ? releases[index].tag : undefined,
			source: sourceUrl(latest.tag, info),
			permissions: info.permissions,
			query: info.query,
			body: info.body,
			text: info.text,
			suggestion: suggestOperation(route, info, operations),
		};
	});

	const stale = result.stale
		.map((operation) => {
			const key = normalize(`${operation.method} ${operation.path}`);
			const index = keysByRelease.findIndex((keys) => !keys.has(key));
			return {
				route: `${operation.method} ${operation.path}`,
				operation: operation.value,
				removedIn: index > 0 ? releases[index].tag : undefined,
			};
		})
		.sort((a, b) => byPath(a.route, b.route));

	const state = {
		latest: latest.tag,
		missing: missing.map((entry) => normalize(entry.route)),
		stale: stale.map((entry) => entry.operation),
	};

	return {
		supported,
		latest: latest.tag,
		releases: releases.map((release) => release.tag),
		total: result.total,
		covered: result.covered,
		drift: missing.length > 0 || stale.length > 0,
		fingerprint: createHash('sha256')
			.update(JSON.stringify([state.missing, state.stale]))
			.digest('hex')
			.slice(0, 12),
		state,
		missing,
		stale,
		unresolved,
	};
}

/** The issue title for a report with drift. */
export function issueTitle(report) {
	const parts = [];
	if (report.missing.length > 0)
		parts.push(plural(report.missing.length, 'route') + ' without an operation');
	if (report.stale.length > 0) parts.push(plural(report.stale.length, 'operation') + ' broken');
	return `API drift: Calagopus Panel ${versionOf(report.latest)} has ${parts.join(', ')}`;
}

function routeLine(entry) {
	const details = [];
	if (entry.permissions.length > 0) {
		details.push(entry.permissions.map((permission) => `\`${permission}\``).join(' or '));
	}
	if (entry.query.length > 0) details.push(`query: ${entry.query.join(', ')}`);
	if (entry.body) details.push('JSON body');
	if (entry.text) details.push('text response');
	if (entry.source) details.push(`[source](${entry.source})`);
	return `- [ ] \`${entry.route}\` · ${entry.suggestion.resourceName}${details.length > 0 ? ` · ${details.join(' · ')}` : ''}`;
}

/** Renders a list of missing routes, grouped by the release that introduced them. */
export function renderMissing(missing, { headingLevel = 3 } = {}) {
	const groups = new Map();
	for (const entry of missing) {
		const key = entry.introducedIn ?? '';
		groups.set(key, [...(groups.get(key) ?? []), entry]);
	}

	const lines = [];
	for (const [tag, entries] of groups) {
		const heading = tag
			? `New in [${versionOf(tag)}](${releaseUrl(tag)})`
			: 'Already in the supported release';
		lines.push(`${'#'.repeat(headingLevel)} ${heading} · ${plural(entries.length, 'route')}`, '');
		lines.push(...entries.map(routeLine), '');
	}
	return lines;
}

/** Renders the issue body, ending with a hidden state marker for the next run. */
export function renderIssue(report, { runUrl, date = new Date() } = {}) {
	const percent = ((report.covered / report.total) * 100).toFixed(1);
	const lines = [
		`The node supports **Calagopus Panel ${report.supported}**. The latest release is **[${versionOf(report.latest)}](${releaseUrl(report.latest)})**.`,
		`The operations cover **${report.covered} of ${report.total}** of its routes (${percent} %).`,
		'',
	];

	if (report.stale.length > 0) {
		lines.push(
			'> [!CAUTION]',
			`> ${plural(report.stale.length, 'operation points', 'operations point')} to a route that the latest panel release no longer has. Users who update the panel get \`404 Not Found\` there.`,
			'',
			'### Broken operations',
			'',
			...report.stale.map(
				(entry) =>
					`- [ ] \`${entry.operation}\` · \`${entry.route}\`${entry.removedIn ? ` · removed in [${versionOf(entry.removedIn)}](${releaseUrl(entry.removedIn)})` : ''}`,
			),
			'',
		);
	}

	if (report.missing.length > 0) {
		lines.push(
			'> [!TIP]',
			'> Until an operation exists, these routes can be called with the **Custom Request** resource.',
			'',
			...renderMissing(report.missing),
		);

		const byResource = new Map();
		for (const entry of report.missing) {
			const { resource } = entry.suggestion;
			byResource.set(resource, [...(byResource.get(resource) ?? []), entry.suggestion]);
		}
		const newIdentifiers = [
			...new Set(report.missing.flatMap((entry) => entry.suggestion.newIdentifiers)),
		].sort();

		lines.push(
			'<details>',
			'<summary>Suggested operations for <code>nodes/Calagopus/operations.ts</code></summary>',
			'',
			'Generated from the most similar existing operation. Check names and write the descriptions before using them.',
			'',
			'```ts',
			...[...byResource.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.flatMap(([, suggestions], index) => [
					...(index > 0 ? [''] : []),
					...suggestions.map((suggestion) => suggestion.code),
				]),
			'```',
			'',
		);

		if (newIdentifiers.length > 0) {
			lines.push(
				`New path parameters for \`IdentifierName\` and \`identifierLabels\`: ${newIdentifiers.map((id) => `\`${id}\``).join(', ')}`,
				'',
			);
		}

		lines.push('</details>', '');
	}

	if (report.unresolved.length > 0) {
		lines.push(
			'> [!WARNING]',
			`> ${plural(report.unresolved.length, 'router module')} of the panel could not be read, so routes may be missing from this report: ${report.unresolved.map((entry) => `\`${entry}\``).join(', ')}`,
			'',
		);
	}

	lines.push(
		'### How to resolve',
		'',
		`Add the operations, set \`calagopus.panelVersion\` in \`package.json\` to \`${versionOf(report.latest)}\` and check the result with:`,
		'',
		'```bash',
		`git clone --depth 1 --branch ${report.latest} https://github.com/${PANEL_REPOSITORY}.git ../panel`,
		'npm run build && npm run api:coverage -- ../panel --strict',
		'```',
		'',
		'---',
		`<sub>Updated ${date.toISOString().slice(0, 10)} by the API drift workflow${runUrl ? ` ([run](${runUrl}))` : ''}. Compared releases: ${report.releases.map(versionOf).join(', ')}. This issue updates itself and closes once every route is covered.</sub>`,
		'',
		`<!-- ${STATE_MARKER}: ${JSON.stringify(report.state)} -->`,
	);

	return lines.join('\n');
}

function usage(message) {
	if (message) console.error(`error: ${message}\n`);
	console.error(
		'usage: node scripts/api-drift-report.mjs --out <dir> --release <tag>=<checkout> [--release ...]',
	);
	process.exit(64);
}

function main() {
	const args = process.argv.slice(2);
	const releases = [];
	let out;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '--out') {
			out = args[++index];
		} else if (arg === '--release') {
			const [tag, checkout] = (args[++index] ?? '').split('=');
			if (!tag || !checkout) usage(`invalid release ${args[index]}`);
			releases.push({ tag, checkout: resolve(checkout) });
		} else {
			usage(`unknown argument ${arg}`);
		}
	}

	if (!out || releases.length === 0) usage();

	let operations, supported;
	const unresolved = [];
	try {
		operations = loadOperations();
		supported = supportedPanelVersion();
		for (const release of releases) {
			const collected = collectRoutes(release.checkout);
			release.routes = collected.routes;
			if (release === releases.at(-1)) unresolved.push(...collected.unresolved);
		}
	} catch (error) {
		usage(error.message);
	}

	const report = buildReport({ releases, operations, supported, unresolved });
	const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
	const runUrl =
		GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
			? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
			: undefined;

	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
	writeFileSync(join(out, 'issue.md'), `${renderIssue(report, { runUrl })}\n`);

	console.log(
		report.drift
			? `${issueTitle(report)} (fingerprint ${report.fingerprint})`
			: `No drift: every route of ${report.latest} is covered.`,
	);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main();
}
