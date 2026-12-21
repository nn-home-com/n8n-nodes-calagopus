// Keeps one GitHub issue in sync with the API drift report. Runs in
// actions/github-script:
//
//   const { default: syncIssue } = await import(`${process.env.GITHUB_WORKSPACE}/scripts/api-drift-issue.mjs`);
//   await syncIssue({ github, context, core, report, body });
//
// - Drift and no open issue: opens one.
// - Drift and an open issue: updates its body, and comments when routes were
//   added or covered since the last run, so subscribers only hear about news.
// - No drift: closes the open issue with a comment.

import { issueTitle, renderMissing, STATE_MARKER } from './api-drift-report.mjs';

export const LABEL = 'api-drift';
export const BREAKING_LABEL = 'breaking';

const LABELS = {
	[LABEL]: { color: 'fbca04', description: 'Calagopus Panel routes the node does not cover yet' },
	[BREAKING_LABEL]: { color: 'b60205', description: 'Operations that a panel release broke' },
};

const plural = (count, word, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;
const versionOf = (tag) => tag.replace(/^release-/, '');

/** Reads the state that the previous run stored in the issue body. */
export function parseState(body) {
	const match = new RegExp(`<!-- ${STATE_MARKER}: (.*?) -->`).exec(body ?? '');
	if (!match) return undefined;
	try {
		return JSON.parse(match[1]);
	} catch {
		return undefined;
	}
}

/** Builds the comment announcing changes since `previous`, or returns undefined if there are none. */
export function changeComment(previous, report, { sha } = {}) {
	const known = new Set(previous.missing);
	const knownStale = new Set(previous.stale);
	const current = new Set(report.state.missing);

	// report.state.missing holds the normalized routes in the order of report.missing.
	const added = report.missing.filter((_, index) => !known.has(report.state.missing[index]));
	const broken = report.stale.filter((entry) => !knownStale.has(entry.operation));
	const covered = previous.missing.filter((key) => !current.has(key));
	const fixed = previous.stale.filter((value) => !report.state.stale.includes(value));

	if (added.length === 0 && broken.length === 0 && covered.length === 0 && fixed.length === 0) {
		return undefined;
	}

	const lines = [];

	if (broken.length > 0) {
		lines.push(
			`### :warning: ${plural(broken.length, 'operation')} broken`,
			'',
			...broken.map(
				(entry) =>
					`- \`${entry.operation}\` · \`${entry.route}\`${entry.removedIn ? ` · removed in ${versionOf(entry.removedIn)}` : ''}`,
			),
			'',
		);
	}

	if (added.length > 0) {
		lines.push(
			previous.latest === report.latest
				? `### ${plural(added.length, 'new route')}`
				: `### Calagopus Panel ${versionOf(report.latest)} brings ${plural(added.length, 'new route')}`,
			'',
			...renderMissing(added, { headingLevel: 4 }).map((line) => line.replace(/^- \[ \] /, '- ')),
		);
	}

	if (covered.length > 0 || fixed.length > 0) {
		const parts = [];
		if (covered.length > 0) parts.push(`${plural(covered.length, 'route')} covered`);
		if (fixed.length > 0) parts.push(`${plural(fixed.length, 'operation')} fixed`);
		lines.push(
			`:white_check_mark: ${parts.join(', ')}${sha ? ` as of ${sha}` : ''}. ${plural(report.missing.length, 'route')} left.`,
			'',
		);
	}

	return lines.join('\n').trim();
}

async function ensureLabel(github, repo, name) {
	try {
		await github.rest.issues.getLabel({ ...repo, name });
	} catch (error) {
		if (error.status !== 404) throw error;
		await github.rest.issues.createLabel({ ...repo, name, ...LABELS[name] });
	}
}

async function findIssue(github, repo) {
	const issues = await github.paginate(github.rest.issues.listForRepo, {
		...repo,
		state: 'open',
		labels: LABEL,
		per_page: 100,
	});
	return issues.find((issue) => !issue.pull_request && parseState(issue.body));
}

/**
 * Opens, updates or closes the drift issue. Returns what it did:
 * `created`, `updated`, `unchanged`, `closed` or `none`.
 */
export default async function syncIssue({ github, context, core, report, body }) {
	const repo = context.repo;
	const sha = context.sha?.slice(0, 7);
	const issue = await findIssue(github, repo);

	if (!report.drift) {
		if (!issue) {
			core.info(`No drift against ${report.latest} and no open issue.`);
			return { action: 'none' };
		}

		await github.rest.issues.createComment({
			...repo,
			issue_number: issue.number,
			body: `:tada: Every route of Calagopus Panel ${versionOf(report.latest)} is covered${sha ? ` as of ${sha}` : ''}. Closing.`,
		});
		await github.rest.issues.update({
			...repo,
			issue_number: issue.number,
			state: 'closed',
			state_reason: 'completed',
		});
		core.info(`Closed #${issue.number}.`);
		return { action: 'closed', number: issue.number };
	}

	const labels = [LABEL, ...(report.stale.length > 0 ? [BREAKING_LABEL] : [])];
	for (const label of labels) await ensureLabel(github, repo, label);
	const title = issueTitle(report);

	if (!issue) {
		const { data } = await github.rest.issues.create({ ...repo, title, body, labels });
		core.notice(`Opened #${data.number}: ${title}`);
		return { action: 'created', number: data.number };
	}

	const previous = parseState(issue.body);
	const comment = changeComment(previous, report, { sha });
	const bodyChanged =
		issue.body.replace(/<sub>.*<\/sub>/s, '') !== body.replace(/<sub>.*<\/sub>/s, '');

	if (!comment && !bodyChanged && issue.title === title) {
		core.info(`#${issue.number} is up to date.`);
		return { action: 'unchanged', number: issue.number };
	}

	const currentLabels = issue.labels.map((label) =>
		typeof label === 'string' ? label : label.name,
	);
	await github.rest.issues.update({
		...repo,
		issue_number: issue.number,
		title,
		body,
		labels: [...new Set([...currentLabels.filter((label) => label !== BREAKING_LABEL), ...labels])],
	});

	if (comment) {
		await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body: comment });
	}

	core.notice(`Updated #${issue.number}: ${title}`);
	return { action: 'updated', number: issue.number };
}
