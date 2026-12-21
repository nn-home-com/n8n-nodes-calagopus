import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { Calagopus } = require('../dist/nodes/Calagopus/Calagopus.node.js');

/**
 * Builds a minimal IExecuteFunctions stand-in that records outgoing requests
 * and answers them with `respond(requestOptions)`.
 */
function createContext({ parameters, respond, binary = {}, continueOnFail = false }) {
	const requests = [];

	const context = {
		getInputData: () => [{ json: {}, binary }],
		getCredentials: async () => ({ baseUrl: 'https://panel.example.com/', apiToken: 'token' }),
		getNode: () => ({ name: 'Calagopus', type: 'calagopus', typeVersion: 1, parameters: {} }),
		getNodeParameter: (name, _itemIndex, fallback) => {
			if (name in parameters) return parameters[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`Unexpected parameter lookup: ${name}`);
		},
		continueOnFail: () => continueOnFail,
		helpers: {
			httpRequestWithAuthentication: async (credentialsType, requestOptions) => {
				assert.equal(credentialsType, 'calagopusApi');
				requests.push(requestOptions);
				return respond(requestOptions);
			},
			assertBinaryData: (_itemIndex, propertyName) => {
				if (!binary[propertyName]) throw new Error(`No binary data in ${propertyName}`);
				return binary[propertyName];
			},
			getBinaryDataBuffer: async (_itemIndex, propertyName) =>
				Buffer.from(binary[propertyName].data, 'base64'),
			prepareBinaryData: async (buffer, fileName, mimeType) => ({
				data: buffer.toString('base64'),
				fileName,
				mimeType,
			}),
		},
	};

	return { context, requests };
}

const run = (context) => new Calagopus().execute.call(context);

describe('Calagopus node', () => {
	it('fills path parameters and merges structured fields with the JSON body', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverBackups.create',
				serverUuid: 'a1b2',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				backupName: 'nightly',
				backupIgnoredFiles: '*.log\n\ncache/\n',
				backupGroupUuidBody: 'group-1',
				bodyJson: '{"name": "override"}',
			},
			respond: () => ({ backup: { uuid: 'b1' } }),
		});

		const [[item]] = await run(context);

		assert.equal(requests[0].baseURL, 'https://panel.example.com');
		assert.equal(requests[0].url, '/api/client/servers/a1b2/backups');
		assert.equal(requests[0].method, 'POST');
		assert.deepEqual(requests[0].body, {
			name: 'override',
			ignored_files: ['*.log', 'cache/'],
			backup_group_uuid: 'group-1',
		});
		assert.deepEqual(item.json, { backup: { uuid: 'b1' } });
	});

	it('url-encodes identifiers', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'adminSettings.deleteEmailVariable',
				emailVariableName: 'support url',
				queryJson: '{}',
				additionalOptions: {},
			},
			respond: () => ({}),
		});

		await run(context);

		assert.equal(requests[0].url, '/api/admin/system/email/variables/support%20url');
		assert.equal(requests[0].body, undefined);
	});

	it('sends the power action for database instances', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverDatabaseInstances.setPowerState',
				serverUuid: 's1',
				databaseInstanceUuid: 'i1',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				powerAction: 'restart',
				bodyJson: '{}',
			},
			respond: () => ({}),
		});

		await run(context);

		assert.equal(requests[0].url, '/api/client/servers/s1/databases/instances/i1/power');
		assert.deepEqual(requests[0].body, { action: 'restart' });
	});

	it('always sends the required force flag when retrying failed backup deletions', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'adminNodes.retryFailedDeletions',
				nodeUuid: 'n1',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				bodyJson: '{"detached": true}',
			},
			respond: () => ({ queued: 2 }),
		});

		await run(context);

		assert.equal(requests[0].url, '/api/admin/nodes/n1/backups/retry-failed-deletions');
		assert.deepEqual(requests[0].body, { force: false, detached: true });
	});

	it('deletes selected trash entries', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverFiles.deleteTrash',
				serverUuid: 's1',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				trashSelector: 'uuids',
				trashEntryUuids: 't1\n\n t2 \n',
				bodyJson: '{}',
			},
			respond: () => ({ deleted: 2 }),
		});

		await run(context);

		assert.equal(requests[0].method, 'DELETE');
		assert.equal(requests[0].url, '/api/client/servers/s1/files/trash');
		assert.deepEqual(requests[0].body, { selector: { type: 'uuids', uuids: ['t1', 't2'] } });
	});

	it('empties the whole trash', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverFiles.deleteTrash',
				serverUuid: 's1',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				trashSelector: 'all',
				bodyJson: '{}',
			},
			respond: () => ({ deleted: 5 }),
		});

		await run(context);

		assert.deepEqual(requests[0].body, { selector: { type: 'all' } });
	});

	it('builds the resource history query from its fields', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'clientServer.getResourceHistory',
				serverUuid: 's1',
				historyStart: '2026-12-20T00:00:00.000+01:00',
				historyEnd: '2026-12-21T00:00:00.000+01:00',
				historyPoints: 48,
				queryJson: '{}',
				additionalOptions: {},
			},
			respond: () => ({ history: { points: [] } }),
		});

		await run(context);

		assert.equal(requests[0].method, 'GET');
		assert.equal(requests[0].url, '/api/client/servers/s1/resources/history');
		assert.deepEqual(requests[0].qs, {
			start: '2026-12-20T00:00:00.000+01:00',
			end: '2026-12-21T00:00:00.000+01:00',
			points: 48,
		});
		assert.equal(requests[0].body, undefined);
	});

	it('lets Query Parameters JSON override query fields', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'clientServer.getResourceHistory',
				serverUuid: 's1',
				historyStart: '2026-12-20T00:00:00Z',
				historyEnd: '2026-12-21T00:00:00Z',
				historyPoints: 96,
				queryJson: '{"points": 2000}',
				additionalOptions: {},
			},
			respond: () => ({ history: { points: [] } }),
		});

		await run(context);

		assert.deepEqual(requests[0].qs, {
			start: '2026-12-20T00:00:00Z',
			end: '2026-12-21T00:00:00Z',
			points: 2000,
		});
	});

	it('does not add query fields to other operations', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'clientServer.getResources',
				serverUuid: 's1',
				queryJson: '{}',
				additionalOptions: {},
			},
			respond: () => ({}),
		});

		await run(context);

		assert.deepEqual(requests[0].qs, {});
	});

	it('restores paths from a trash entry', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverFiles.restoreTrashEntry',
				serverUuid: 's1',
				trashEntryUuid: 't1',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				trashRestorePaths: 'config.yml\n\n world/level.dat \n',
				trashRestoreOverwrite: true,
				bodyJson: '{}',
			},
			respond: () => ({ restored: [], conflicts: [], entry: null }),
		});

		await run(context);

		assert.equal(requests[0].method, 'POST');
		assert.equal(requests[0].url, '/api/client/servers/s1/files/trash/t1/restore');
		assert.deepEqual(requests[0].body, {
			files: [{ from: 'config.yml' }, { from: 'world/level.dat' }],
			overwrite: true,
		});
	});

	it('returns restored files by restoration ID', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverFiles.returnRestoredFiles',
				serverUuid: 's1',
				trashEntryUuid: 't1',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				trashRestorationIds: 'r1\nr2',
				bodyJson: '{}',
			},
			respond: () => ({ returned: ['r1', 'r2'], unavailable: [], entry: null }),
		});

		await run(context);

		assert.equal(requests[0].url, '/api/client/servers/s1/files/trash/t1/return');
		assert.deepEqual(requests[0].body, { restorations: ['r1', 'r2'] });
	});

	it('fetches SSH host keys for a Git repository', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'adminEggRepositories.getSshHostKeys',
				queryJson: '{}',
				additionalOptions: {},
				bodyMode: 'json',
				gitRepositoryUrl: 'git@github.com:example/eggs.git',
				bodyJson: '{}',
			},
			respond: () => ({ ssh_host_keys: [] }),
		});

		await run(context);

		assert.equal(requests[0].url, '/api/admin/egg-repositories/ssh-host-keys');
		assert.deepEqual(requests[0].body, { git_repository: 'git@github.com:example/eggs.git' });
	});

	it('returns a plain text crash log as data', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'clientServer.getCrashLog',
				serverUuid: 's1',
				crashId: '1767225600000',
				queryJson: '{}',
				additionalOptions: {},
			},
			respond: () => 'java.lang.OutOfMemoryError',
		});

		const [[item]] = await run(context);

		assert.equal(requests[0].method, 'GET');
		assert.equal(requests[0].url, '/api/client/servers/s1/logs/crashes/1767225600000');
		assert.deepEqual(item.json, { data: 'java.lang.OutOfMemoryError' });
	});

	it('defaults file writes to a raw text body', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverFiles.write',
				serverUuid: 's1',
				queryJson: '{"file": "/server.properties"}',
				additionalOptions: {},
				rawBody: 'motd=hello',
			},
			respond: () => ({}),
		});

		await run(context);

		assert.equal(requests[0].body, 'motd=hello');
		assert.equal(requests[0].json, false);
		assert.deepEqual(requests[0].qs, { file: '/server.properties' });
		assert.equal(requests[0].headers['Content-Type'], 'text/plain');
	});

	it('uploads binary input data', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverDatabaseInstances.importDatabase',
				serverUuid: 's1',
				databaseInstanceUuid: 'i1',
				databaseUuid: 'd1',
				queryJson: '{}',
				additionalOptions: {},
				binaryPropertyName: 'dump',
			},
			binary: {
				dump: {
					data: Buffer.from('CREATE TABLE t ();').toString('base64'),
					mimeType: 'application/sql',
				},
			},
			respond: () => ({}),
		});

		await run(context);

		assert.equal(
			requests[0].url,
			'/api/client/servers/s1/databases/instances/i1/databases/d1/import',
		);
		assert.equal(requests[0].body.toString(), 'CREATE TABLE t ();');
		assert.equal(requests[0].json, false);
		assert.equal(requests[0].headers['Content-Type'], 'application/sql');
	});

	it('returns downloaded files as binary data', async () => {
		const { context, requests } = createContext({
			parameters: {
				operation: 'serverDatabaseInstances.exportDatabase',
				serverUuid: 's1',
				databaseInstanceUuid: 'i1',
				databaseUuid: 'd1',
				queryJson: '{}',
				additionalOptions: {},
				binaryOutputPropertyName: 'export',
			},
			respond: () => ({
				statusCode: 200,
				headers: {
					'content-type': 'application/octet-stream',
					'content-disposition': 'attachment; filename="app.sql"',
				},
				body: new TextEncoder().encode('-- dump').buffer,
			}),
		});

		const [[item]] = await run(context);

		assert.equal(requests[0].encoding, 'arraybuffer');
		assert.equal(requests[0].returnFullResponse, true);
		assert.deepEqual(item.json, {
			fileName: 'app.sql',
			mimeType: 'application/octet-stream',
			fileSize: 7,
		});
		assert.equal(Buffer.from(item.binary.export.data, 'base64').toString(), '-- dump');
	});

	it('prefers the RFC 5987 file name of a download', async () => {
		const { context } = createContext({
			parameters: {
				operation: 'serverDatabaseInstances.export',
				serverUuid: 's1',
				databaseInstanceUuid: 'i1',
				queryJson: '{}',
				additionalOptions: {},
				binaryOutputPropertyName: 'data',
			},
			respond: () => ({
				statusCode: 200,
				headers: {
					'content-disposition': `attachment; filename="fallback.rdb"; filename*=UTF-8''cache%20dump.rdb`,
				},
				body: new ArrayBuffer(0),
			}),
		});

		const [[item]] = await run(context);

		assert.equal(item.json.fileName, 'cache dump.rdb');
		assert.equal(item.json.mimeType, 'application/octet-stream');
	});

	it('returns error bodies of ignored download failures as JSON', async () => {
		const { context } = createContext({
			parameters: {
				operation: 'serverDatabaseInstances.export',
				serverUuid: 's1',
				databaseInstanceUuid: 'i1',
				queryJson: '{}',
				additionalOptions: { ignoreHttpStatusErrors: true },
				binaryOutputPropertyName: 'data',
			},
			respond: () => ({
				statusCode: 400,
				headers: { 'content-type': 'application/json' },
				body: new TextEncoder().encode('{"errors":["only redis"]}').buffer,
			}),
		});

		const [[item]] = await run(context);

		assert.deepEqual(item.json, { statusCode: 400, body: { errors: ['only redis'] } });
		assert.equal(item.binary, undefined);
	});

	it('reports failures per item when continue on fail is enabled', async () => {
		const { context } = createContext({
			parameters: {
				operation: 'clientAccount.get',
				queryJson: 'not json',
				additionalOptions: {},
			},
			respond: () => ({}),
			continueOnFail: true,
		});

		const [[item]] = await run(context);

		assert.match(item.json.error, /JSON/);
		assert.equal(item.pairedItem, 0);
	});
});
