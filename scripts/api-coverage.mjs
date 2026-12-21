#!/usr/bin/env node
// Compares the operations exposed by the node against the HTTP routes of a
// Calagopus Panel source checkout. See panel-routes.mjs for how routes are read.
//
// Usage:
//   node scripts/api-coverage.mjs <panel-checkout> [--strict] [--json]
//
// Exit codes:
//   0  every operation maps to an existing route (and, with --strict, every
//      route is covered by an operation)
//   1  at least one operation points to a route that does not exist
//   2  --strict was given and at least one route is not covered
//   64 invalid usage

import { resolve } from 'node:path';
import { collectRoutes, compare, loadOperations } from './panel-routes.mjs';

function usage(message) {
	if (message) {
		console.error(`error: ${message}\n`);
	}
	console.error('usage: node scripts/api-coverage.mjs <panel-checkout> [--strict] [--json]');
	process.exit(64);
}

function main() {
	const args = process.argv.slice(2);
	const strict = args.includes('--strict');
	const asJson = args.includes('--json');
	const positional = args.filter((arg) => !arg.startsWith('--'));

	if (positional.length !== 1) {
		usage();
	}

	let routes, unresolved, operations;
	try {
		({ routes, unresolved } = collectRoutes(resolve(positional[0])));
		operations = loadOperations();
	} catch (error) {
		usage(error.message);
	}

	const result = compare(routes, operations);
	const summary = {
		routes: result.total,
		covered: result.covered,
		missing: result.missing,
		stale: result.stale
			.map((operation) => `${operation.method} ${operation.path} (${operation.value})`)
			.sort(),
		unresolved,
	};

	if (asJson) {
		console.log(JSON.stringify(summary, null, 2));
	} else {
		const percent = ((summary.covered / summary.routes) * 100).toFixed(1);
		console.log(`Covered ${summary.covered} of ${summary.routes} panel routes (${percent}%).`);

		if (summary.stale.length > 0) {
			console.log(`\nOperations without a matching panel route (${summary.stale.length}):`);
			for (const entry of summary.stale) console.log(`  ${entry}`);
		}

		if (summary.missing.length > 0) {
			console.log(`\nPanel routes without an operation (${summary.missing.length}):`);
			for (const entry of summary.missing) console.log(`  ${entry}`);
		}

		if (unresolved.length > 0) {
			console.log(`\nRouter modules that could not be resolved (${unresolved.length}):`);
			for (const entry of unresolved) console.log(`  ${entry}`);
		}
	}

	if (summary.stale.length > 0) {
		process.exit(1);
	}

	if (strict && summary.missing.length > 0) {
		process.exit(2);
	}
}

main();
