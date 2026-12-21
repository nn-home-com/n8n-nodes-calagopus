// Reads the HTTP routes of a Calagopus Panel source checkout and the operations
// of the compiled node.
//
// The panel registers its routes with utoipa-axum: every router module nests
// child modules via `.nest("/segment", child::router(state))` and declares its
// handlers with `#[utoipa::path(method, path = "/...")]`. Walking that tree from
// `backend/src/routes/mod.rs` yields the full route table without building the
// panel.

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Route prefixes that are intentionally not exposed as operations:
// - /api/auth: interactive login, registration and password reset flows
// - /api/remote: endpoints called by Wings and database agents, not by users
export const EXCLUDED_PREFIXES = ['/api/auth/', '/api/remote/'];

// Routes registered outside the routes tree.
const EXTRA_ROUTES = ['GET /openapi.json'];

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function childModuleFile(parentFile, moduleName) {
	const directory =
		basename(parentFile) === 'mod.rs' ? dirname(parentFile) : parentFile.replace(/\.rs$/, '');

	for (const candidate of [
		join(directory, `${moduleName}.rs`),
		join(directory, moduleName, 'mod.rs'),
	]) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}

	return undefined;
}

const unique = (values) => [...new Set(values)];

/**
 * Describes the handler that starts at `start` in `source`: the permissions it
 * checks, its query and path parameters, whether it reads a request body and
 * whether it answers with plain text instead of JSON.
 */
function describeHandler(source, start) {
	const rest = source.slice(start + 1);
	const end = rest.search(/#\[utoipa::path\(|pub fn router\(/);
	const handler = end === -1 ? rest : rest.slice(0, end);
	const attribute = handler.slice(0, Math.max(handler.indexOf('pub async fn'), 0));

	return {
		permissions: unique(
			[...handler.matchAll(/has_(?:admin|server|user)_permission\(\s*"([^"]+)"/g)].map(
				(match) => match[1],
			),
		),
		query: unique([...attribute.matchAll(/"(\w+)"\s*=\s*[^,()]+,\s*Query/g)].map((m) => m[1])),
		pathParams: Object.fromEntries(
			[...attribute.matchAll(/"(\w+)"\s*=\s*([\w:<>]+)\s*,(?!\s*Query)/g)].map((m) => [m[1], m[2]]),
		),
		body: /request_body\s*=/.test(attribute),
		text: /"Content-Type",\s*"text\/plain"/.test(handler),
	};
}

/**
 * Collects the routes of a panel checkout.
 *
 * Returns `routes`, a map from `METHOD /path` to `{ file, line, permissions,
 * query, pathParams, body, text }` with `file` relative to the checkout and
 * `pathParams` mapping each path parameter to its Rust type, and `unresolved`,
 * the router modules that could not be found.
 */
export function collectRoutes(panelRoot) {
	const routes = new Map(
		EXTRA_ROUTES.map((route) => [
			route,
			{
				file: undefined,
				line: undefined,
				permissions: [],
				query: [],
				pathParams: {},
				body: false,
				text: false,
			},
		]),
	);
	const unresolved = [];

	const walk = (file, prefix) => {
		const source = readFileSync(file, 'utf8');

		for (const match of source.matchAll(/utoipa::path\(\s*(\w+)\s*,\s*path\s*=\s*"([^"]*)"/g)) {
			const path = `${prefix}${match[2]}`.replace(/\/+$/, '') || '/';
			routes.set(`${match[1].toUpperCase()} ${path}`, {
				file: relative(panelRoot, file).split('\\').join('/'),
				line: source.slice(0, match.index).split('\n').length,
				query: [],
				pathParams: {},
				body: false,
				text: false,
				...describeHandler(source, match.index),
			});
		}

		for (const match of source.matchAll(/\.nest\(\s*"([^"]*)"\s*,\s*((?:r#)?[\w:]+)::router\(/g)) {
			const moduleName = match[2].split('::').pop().replace(/^r#/, '');
			const child = childModuleFile(file, moduleName);

			if (child) {
				walk(child, `${prefix}${match[1]}`);
			} else {
				unresolved.push(`${relative(panelRoot, file)}: ${moduleName}`);
			}
		}
	};

	const entry = join(panelRoot, 'backend', 'src', 'routes', 'mod.rs');
	if (!existsSync(entry)) {
		throw new Error(`${entry} not found; is this a Calagopus Panel checkout?`);
	}

	walk(entry, '');
	return { routes, unresolved };
}

/** Whether a route is intentionally not exposed as an operation. */
export const isExcluded = (route) =>
	EXCLUDED_PREFIXES.some((prefix) => route.split(' ')[1].startsWith(prefix));

/** Replaces every `{param}` with `{}` so differently named parameters compare equal. */
export const normalize = (route) => route.replace(/\{[^}]+\}/g, '{}');

/** Sorts routes by path, then by method. */
export const byPath = (a, b) =>
	a.split(' ')[1].localeCompare(b.split(' ')[1]) || a.localeCompare(b);

/** Loads the operations of the compiled node from `dist/`. */
export function loadOperations(root = ROOT) {
	const compiled = join(root, 'dist', 'nodes', 'Calagopus', 'operations.js');

	if (!existsSync(compiled)) {
		throw new Error('dist/ not found; run `npm run build` first');
	}

	return createRequire(import.meta.url)(compiled).operations;
}

/** Reads the panel version the node is verified against from package.json. */
export function supportedPanelVersion(root = ROOT) {
	return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).calagopus.panelVersion;
}

/**
 * Compares operations with the routes of one panel checkout.
 *
 * `missing` lists panel routes without an operation, `stale` lists operations
 * whose route does not exist in the panel.
 */
export function compare(routes, operations) {
	const upstream = new Map(
		[...routes.keys()]
			.filter((route) => !isExcluded(route))
			.map((route) => [normalize(route), route]),
	);
	const covered = new Set();
	const stale = [];

	for (const operation of operations) {
		const key = normalize(`${operation.method} ${operation.path}`);
		if (upstream.has(key)) {
			covered.add(key);
		} else {
			stale.push(operation);
		}
	}

	const missing = [...upstream.entries()]
		.filter(([key]) => !covered.has(key))
		.map(([, route]) => route)
		.sort(byPath);

	return { total: upstream.size, covered: covered.size, missing, stale };
}
