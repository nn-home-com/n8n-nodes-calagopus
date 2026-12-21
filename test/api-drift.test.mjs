import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
	buildReport,
	issueTitle,
	renderIssue,
	suggestOperation,
} from '../scripts/api-drift-report.mjs';
import syncIssue, { changeComment, parseState } from '../scripts/api-drift-issue.mjs';
import { collectRoutes } from '../scripts/panel-routes.mjs';

/** Writes a minimal panel routes tree and returns its checkout directory. */
function panel(files) {
	const root = mkdtempSync(join(tmpdir(), 'panel-'));
	for (const [path, source] of Object.entries(files)) {
		const file = join(root, 'backend', 'src', 'routes', path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, source);
	}
	return root;
}

const handler = (method, { path = '/', params = '', extra = '', body = '' } = {}) => `
mod ${method} {
    #[utoipa::path(${method}, path = "${path}", responses(
        (status = OK, body = inline(Response)),
    ), params(${params})${extra})]
    pub async fn route(permissions: GetPermissionManager) -> ApiResponseResult {
        ${body}
    }
}
`;

const servers = (crashes) => ({
	'mod.rs':
		'pub fn router(state: &State) { OpenApiRouter::new().nest("/api", api::router(state)) }',
	'api/mod.rs':
		'pub fn router(state: &State) { OpenApiRouter::new().nest("/servers", servers::router(state)) }',
	'api/servers/mod.rs': `
${handler('get', { body: 'permissions.has_admin_permission("servers.read")?;' })}
pub fn router(state: &State) {
    OpenApiRouter::new().nest("/{server}", _server_::router(state))
}`,
	'api/servers/_server_/mod.rs': `
${handler('get', { params: '("server" = uuid::Uuid, description = "The server ID"),' })}
pub fn router(state: &State) {
    OpenApiRouter::new()${crashes ? '.nest("/crashes", crashes::router(state))' : ''}
}`,
	...(crashes && {
		'api/servers/_server_/crashes/mod.rs': `
${handler('get', {
	params: '("server" = uuid::Uuid,), ("page" = i64, Query, description = "The page number"),',
	body: 'permissions.has_server_permission("control.read-console")?;',
})}
pub fn router(state: &State) {
    OpenApiRouter::new().nest("/{crash}", _crash_::router(state))
}`,
		'api/servers/_server_/crashes/_crash_.rs': `
${handler('get', {
	params: '("server" = uuid::Uuid,), ("crash" = i64, description = "The crash ID"),',
	body: 'ApiResponse::new_stream(log).with_header("Content-Type", "text/plain").ok()',
})}
${handler('delete', {
	params: '("server" = uuid::Uuid,), ("crash" = i64,),',
	extra: ', request_body = inline(Payload)',
})}
pub fn router(state: &State) { OpenApiRouter::new() }`,
	}),
});

const op = (value, method, path, identifiers = []) => ({
	resource: 'servers',
	resourceName: 'Servers',
	name: value,
	value: `servers.${value}`,
	method,
	path,
	identifiers,
});

const operations = [
	op('getOpenApi', 'GET', '/openapi.json'),
	op('getMany', 'GET', '/api/servers'),
	op('get', 'GET', '/api/servers/{serverUuid}', ['serverUuid']),
];

const releases = () => [
	{ tag: 'release-1.0.0', routes: collectRoutes(panel(servers(false))).routes },
	{ tag: 'release-1.1.0', routes: collectRoutes(panel(servers(true))).routes },
];

describe('panel routes', () => {
	it('reads permissions, parameters, bodies and text responses', () => {
		const { routes, unresolved } = collectRoutes(panel(servers(true)));

		assert.deepEqual(unresolved, []);
		assert.deepEqual(routes.get('GET /api/servers/{server}/crashes'), {
			file: 'backend/src/routes/api/servers/_server_/crashes/mod.rs',
			line: 4,
			permissions: ['control.read-console'],
			query: ['page'],
			pathParams: { server: 'uuid::Uuid' },
			body: false,
			text: false,
		});
		assert.equal(routes.get('GET /api/servers/{server}/crashes/{crash}').text, true);
		assert.deepEqual(routes.get('GET /api/servers/{server}/crashes/{crash}').pathParams, {
			server: 'uuid::Uuid',
			crash: 'i64',
		});
		assert.equal(routes.get('DELETE /api/servers/{server}/crashes/{crash}').body, true);
	});
});

describe('API drift report', () => {
	it('attributes missing routes to the release that introduced them', () => {
		const report = buildReport({ releases: releases(), operations, supported: '1.0.0' });

		assert.equal(report.drift, true);
		assert.equal(report.total, 6);
		assert.equal(report.covered, 3);
		assert.deepEqual(
			report.missing.map((entry) => [entry.route, entry.introducedIn]),
			[
				['GET /api/servers/{server}/crashes', 'release-1.1.0'],
				['DELETE /api/servers/{server}/crashes/{crash}', 'release-1.1.0'],
				['GET /api/servers/{server}/crashes/{crash}', 'release-1.1.0'],
			],
		);
		assert.deepEqual(report.stale, []);
		assert.equal(
			issueTitle(report),
			'API drift: Calagopus Panel 1.1.0 has 3 routes without an operation',
		);
	});

	it('suggests operations based on the most similar existing one', () => {
		const { routes } = collectRoutes(panel(servers(true)));
		const route = 'DELETE /api/servers/{server}/crashes/{crash}';

		assert.deepEqual(suggestOperation(route, routes.get(route), operations), {
			resource: 'servers',
			resourceName: 'Servers',
			name: 'Delete Crash',
			value: 'servers.deleteCrash',
			newIdentifiers: ['crashId'],
			code: "op('servers', 'Servers', 'Delete Crash', 'servers.deleteCrash', 'DELETE', '/api/servers/{serverUuid}/crashes/{crashId}', 'TODO: describe', ['serverUuid', 'crashId'], { hasBody: true }),",
		});
	});

	it('reports operations whose route was removed', () => {
		const report = buildReport({
			releases: releases().reverse(),
			operations: [...operations, op('getCrashes', 'GET', '/api/servers/{serverUuid}/crashes')],
			supported: '1.1.0',
		});

		assert.deepEqual(report.stale, [
			{
				route: 'GET /api/servers/{serverUuid}/crashes',
				operation: 'servers.getCrashes',
				removedIn: 'release-1.0.0',
			},
		]);
		assert.match(issueTitle(report), /1 operation broken$/);
		assert.match(renderIssue(report), /\[!CAUTION\]/);
	});

	it('stores its state in the issue body', () => {
		const report = buildReport({ releases: releases(), operations, supported: '1.0.0' });
		const body = renderIssue(report, { date: new Date('2026-12-21T06:00:00Z') });

		assert.deepEqual(parseState(body), report.state);
		assert.match(body, /### New in \[1\.1\.0\]\(.*release-1\.1\.0\) · 3 routes/);
		assert.match(
			body,
			/- \[ \] `GET \/api\/servers\/\{server\}\/crashes\/\{crash\}` · Servers · text response/,
		);
		assert.match(body, /`control\.read-console` · query: page/);
	});
});

/** A stand-in for the Octokit client of actions/github-script. */
function fakeGitHub(issues = []) {
	const calls = [];
	const record =
		(name, result = {}) =>
		async (params) => {
			calls.push([name, params]);
			return { data: typeof result === 'function' ? result(params) : result };
		};

	return {
		calls,
		github: {
			paginate: async (_method, params) => {
				calls.push(['listForRepo', params]);
				return issues;
			},
			rest: {
				issues: {
					listForRepo: () => {},
					getLabel: record('getLabel'),
					createLabel: record('createLabel'),
					create: record('create', { number: 7 }),
					update: record('update'),
					createComment: record('createComment'),
				},
			},
		},
	};
}

const context = {
	repo: { owner: 'nn-home-com', repo: 'n8n-nodes-calagopus' },
	sha: 'abcdef123456',
};
const core = { info() {}, notice() {} };
const names = (calls) => calls.map(([name]) => name);

describe('API drift issue', () => {
	const report = buildReport({ releases: releases(), operations, supported: '1.0.0' });
	const body = renderIssue(report);

	it('opens an issue when drift appears', async () => {
		const { github, calls } = fakeGitHub();
		const result = await syncIssue({ github, context, core, report, body });

		assert.deepEqual(result, { action: 'created', number: 7 });
		const [, params] = calls.find(([name]) => name === 'create');
		assert.equal(params.title, issueTitle(report));
		assert.deepEqual(params.labels, ['api-drift']);
	});

	it('leaves an up-to-date issue alone', async () => {
		const issue = { number: 3, title: issueTitle(report), body, labels: [{ name: 'api-drift' }] };
		const { github, calls } = fakeGitHub([issue]);
		const result = await syncIssue({ github, context, core, report, body });

		assert.equal(result.action, 'unchanged');
		assert.ok(!names(calls).includes('update'));
		assert.ok(!names(calls).includes('createComment'));
	});

	it('comments on routes that a new release adds', async () => {
		const older = buildReport({
			releases: releases(),
			operations: [
				...operations,
				op('getCrash', 'GET', '/api/servers/{serverUuid}/crashes/{crashId}'),
			],
			supported: '1.0.0',
		});
		const issue = {
			number: 3,
			title: issueTitle(older),
			body: renderIssue(older),
			labels: [{ name: 'api-drift' }],
		};
		const { github, calls } = fakeGitHub([issue]);
		const result = await syncIssue({ github, context, core, report, body });

		assert.equal(result.action, 'updated');
		const [, comment] = calls.find(([name]) => name === 'createComment');
		assert.match(comment.body, /^### 1 new route/);
		assert.match(comment.body, /`GET \/api\/servers\/\{server\}\/crashes\/\{crash\}`/);
	});

	it('reports progress when routes get covered', () => {
		const covered = buildReport({
			releases: releases(),
			operations: [...operations, op('getCrashes', 'GET', '/api/servers/{serverUuid}/crashes')],
			supported: '1.0.0',
		});

		assert.equal(
			changeComment(report.state, covered, { sha: 'abc1234' }),
			':white_check_mark: 1 route covered as of abc1234. 2 routes left.',
		);
		assert.equal(changeComment(report.state, report), undefined);
	});

	it('closes the issue once everything is covered', async () => {
		const clean = buildReport({
			releases: releases().slice(0, 1),
			operations,
			supported: '1.0.0',
		});
		const issue = { number: 3, title: issueTitle(report), body, labels: [{ name: 'api-drift' }] };
		const { github, calls } = fakeGitHub([issue]);
		const result = await syncIssue({ github, context, core, report: clean, body: '' });

		assert.deepEqual(result, { action: 'closed', number: 3 });
		assert.deepEqual(names(calls).slice(1), ['createComment', 'update']);
		assert.equal(calls.at(-1)[1].state, 'closed');
	});

	it('does nothing without drift or issue', async () => {
		const clean = buildReport({ releases: releases().slice(0, 1), operations, supported: '1.0.0' });
		const { github, calls } = fakeGitHub();

		assert.deepEqual(await syncIssue({ github, context, core, report: clean, body: '' }), {
			action: 'none',
		});
		assert.deepEqual(names(calls), ['listForRepo']);
	});
});
