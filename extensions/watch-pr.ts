import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

const STATUS_KEY = "watch-pr";
const POLL_INTERVAL_MS = 30_000;
const EMPTY_CHECK_GRACE_POLLS = 2;
const MAX_FAILED_RUN_LOGS = 3;
const MAX_LOG_LINES_PER_RUN = 80;
const MAX_THREAD_BODY_CHARS = 400;

type StatusCheckItem = {
	__typename?: string;
	name?: string;
	context?: string;
	status?: string;
	conclusion?: string;
	state?: string;
	detailsUrl?: string;
	targetUrl?: string;
};

type PrSnapshot = {
	number: number;
	url: string;
	headRefOid: string;
	headRefName: string;
	baseRefName: string;
	mergeable: string;
	reviewDecision: string;
	statusCheckRollup: StatusCheckItem[];
};

type ReviewThread = {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	path: string | null;
	line: number | null;
	comments: {
		nodes: Array<{
			author: { login: string } | null;
			body: string;
			url: string;
		}>;
	};
};

type CheckClassification = {
	total: number;
	pending: string[];
	failed: Array<{ name: string; url?: string }>;
	passed: number;
};

type ActiveWatch = {
	cwd: string;
	target?: string;
	prNumber: number;
	prUrl: string;
	headRefOid: string;
	emptyCheckPolls: number;
	polling: boolean;
	timer: ReturnType<typeof setInterval>;
	ctx: ExtensionContext;
};

const FAILED_CONCLUSIONS = new Set([
	"FAILURE",
	"TIMED_OUT",
	"ACTION_REQUIRED",
	"CANCELLED",
	"STALE",
	"STARTUP_FAILURE",
]);

const UNRESOLVED_THREADS_QUERY = `
query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      reviewThreads(first:100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first:10) {
            nodes {
              author { login }
              body
              url
            }
          }
        }
      }
    }
  }
}`;

export function classifyChecks(items: readonly StatusCheckItem[]): CheckClassification {
	const pending: string[] = [];
	const failed: Array<{ name: string; url?: string }> = [];
	let passed = 0;

	for (const item of items) {
		const name = item.name || item.context || "unnamed-check";
		const url = item.detailsUrl || item.targetUrl;

		if (item.__typename === "StatusContext" || (item.state && !item.status)) {
			const state = (item.state ?? "").toUpperCase();
			if (state === "PENDING" || state === "EXPECTED") {
				pending.push(name);
			} else if (state === "FAILURE" || state === "ERROR") {
				failed.push({ name, url });
			} else {
				passed += 1;
			}
			continue;
		}

		const status = (item.status ?? "").toUpperCase();
		const conclusion = (item.conclusion ?? "").toUpperCase();
		if (status !== "COMPLETED") {
			pending.push(name);
		} else if (FAILED_CONCLUSIONS.has(conclusion)) {
			failed.push({ name, url });
		} else {
			passed += 1;
		}
	}

	return { total: items.length, pending, failed, passed };
}

function parseRepoFromUrl(prUrl: string): { owner: string; repo: string } | undefined {
	const match = prUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/i);
	if (!match) return undefined;
	return { owner: match[1]!, repo: match[2]! };
}

function extractActionsRunId(url?: string): string | undefined {
	const match = url?.match(/\/actions\/runs\/(\d+)/);
	return match?.[1];
}

function clipText(text: string, maxChars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars)}…`;
}

async function runGh(args: string[], cwd: string): Promise<string> {
	const { stdout } = await execFileAsync("gh", args, {
		cwd,
		timeout: 30_000,
		maxBuffer: 4 * 1024 * 1024,
	});
	return stdout;
}

async function fetchPrSnapshot(cwd: string, target?: string): Promise<PrSnapshot> {
	const args = [
		"pr",
		"view",
		...(target ? [target] : []),
		"--json",
		"number,url,headRefOid,headRefName,baseRefName,mergeable,reviewDecision,statusCheckRollup",
	];
	const stdout = await runGh(args, cwd);
	const parsed = JSON.parse(stdout) as Partial<PrSnapshot>;
	return {
		number: Number(parsed.number),
		url: String(parsed.url ?? ""),
		headRefOid: String(parsed.headRefOid ?? ""),
		headRefName: String(parsed.headRefName ?? ""),
		baseRefName: String(parsed.baseRefName ?? ""),
		mergeable: String(parsed.mergeable ?? "UNKNOWN"),
		reviewDecision: String(parsed.reviewDecision ?? ""),
		statusCheckRollup: Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [],
	};
}

async function fetchUnresolvedThreads(cwd: string, pr: PrSnapshot): Promise<ReviewThread[]> {
	const repo = parseRepoFromUrl(pr.url);
	if (!repo) return [];
	const stdout = await runGh(
		[
			"api",
			"graphql",
			"-f",
			`query=${UNRESOLVED_THREADS_QUERY}`,
			"-F",
			`owner=${repo.owner}`,
			"-F",
			`repo=${repo.repo}`,
			"-F",
			`number=${pr.number}`,
		],
		cwd,
	);
	const parsed = JSON.parse(stdout) as {
		data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: ReviewThread[] } } } };
	};
	const nodes = parsed.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
	return nodes.filter((thread) => !thread.isResolved);
}

async function fetchFailedLogs(
	cwd: string,
	failed: ReadonlyArray<{ name: string; url?: string }>,
): Promise<Array<{ name: string; runId: string; excerpt: string }>> {
	const seenRuns = new Set<string>();
	const results: Array<{ name: string; runId: string; excerpt: string }> = [];

	for (const check of failed) {
		if (results.length >= MAX_FAILED_RUN_LOGS) break;
		const runId = extractActionsRunId(check.url);
		if (!runId || seenRuns.has(runId)) continue;
		seenRuns.add(runId);
		try {
			const raw = await runGh(["run", "view", runId, "--log-failed"], cwd);
			const lines = raw.trim().split("\n");
			const excerpt = lines.slice(-MAX_LOG_LINES_PER_RUN).join("\n");
			results.push({ name: check.name, runId, excerpt });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			results.push({ name: check.name, runId, excerpt: `Failed to fetch log: ${message}` });
		}
	}

	return results;
}

function formatSettledReport(
	pr: PrSnapshot,
	checks: CheckClassification,
	threads: readonly ReviewThread[],
	logs: ReadonlyArray<{ name: string; runId: string; excerpt: string }>,
): string {
	const hasConflict = pr.mergeable === "CONFLICTING";
	const needsAction = hasConflict || checks.failed.length > 0 || threads.length > 0 || pr.reviewDecision === "CHANGES_REQUESTED";

	const lines: string[] = [
		`PR #${pr.number} (${pr.headRefName} → ${pr.baseRefName}) checks settled: ${pr.url}`,
		`State: mergeable=${pr.mergeable}, review=${pr.reviewDecision || "NONE"}, checks=${checks.passed} passed / ${checks.failed.length} failed (${checks.total} total), unresolvedThreads=${threads.length}`,
	];

	if (hasConflict) {
		lines.push("", "Merge conflict detected against base branch.");
	}

	if (checks.failed.length > 0) {
		lines.push("", "Failed checks:");
		for (const item of checks.failed) {
			lines.push(`- ${item.name}${item.url ? ` (${item.url})` : ""}`);
		}
	}

	if (logs.length > 0) {
		lines.push("", "Failed run log excerpts:");
		for (const log of logs) {
			lines.push(`### ${log.name} (run ${log.runId})`, "```", log.excerpt, "```");
		}
	}

	if (threads.length > 0) {
		lines.push("", `Unresolved review threads (${threads.length}):`);
		for (const thread of threads) {
			const first = thread.comments.nodes[0];
			const author = first?.author?.login ?? "unknown";
			const location = thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""}` : "PR";
			const outdated = thread.isOutdated ? " [outdated]" : "";
			const body = first?.body ? clipText(first.body, MAX_THREAD_BODY_CHARS) : "(no body)";
			lines.push(`- [${thread.id}] ${location}${outdated} (@${author}): ${body}`);
		}
	}

	lines.push(
		"",
		needsAction
			? "Load the `pr-shepherd` skill to triage these failures and review threads, verify fixes locally, and push once."
			: "All PR checks are green with zero unresolved review threads.",
	);

	return lines.join("\n");
}

export default function registerWatchPr(pi: ExtensionAPI) {
	let active: ActiveWatch | undefined;

	const updateStatus = (ctx: ExtensionContext, text?: string) => {
		ctx.ui.setStatus(STATUS_KEY, text ? ctx.ui.theme.fg("accent", text) : undefined);
	};

	const stopWatch = (notify?: string) => {
		if (!active) return;
		clearInterval(active.timer);
		updateStatus(active.ctx, undefined);
		if (notify) active.ctx.ui.notify(notify, "info");
		active = undefined;
	};

	const emitSettled = async (cwd: string, pr: PrSnapshot, checks: CheckClassification) => {
		const [threads, logs] = await Promise.all([
			fetchUnresolvedThreads(cwd, pr).catch(() => []),
			checks.failed.length > 0 ? fetchFailedLogs(cwd, checks.failed) : Promise.resolve([]),
		]);
		pi.sendMessage(
			{
				customType: "watch-pr-settled",
				content: formatSettledReport(pr, checks, threads, logs),
				display: true,
				details: {
					prNumber: pr.number,
					prUrl: pr.url,
					failedChecks: checks.failed.length,
					unresolvedThreads: threads.length,
					mergeable: pr.mergeable,
				},
			},
			{ deliverAs: "followUp", triggerTurn: true },
		);
	};

	const pollOnce = async () => {
		const current = active;
		if (!current || current.polling) return;
		current.polling = true;
		try {
			const pr = await fetchPrSnapshot(current.cwd, current.target);
			if (pr.headRefOid !== current.headRefOid) {
				current.headRefOid = pr.headRefOid;
				current.emptyCheckPolls = 0;
			}
			const checks = classifyChecks(pr.statusCheckRollup);
			if (checks.total === 0 && current.emptyCheckPolls < EMPTY_CHECK_GRACE_POLLS) {
				current.emptyCheckPolls += 1;
				updateStatus(current.ctx, `PR #${pr.number}: waiting for checks…`);
				return;
			}
			if (checks.pending.length > 0) {
				updateStatus(
					current.ctx,
					`PR #${pr.number}: ${checks.pending.length} pending (${checks.passed}✓ ${checks.failed.length}✗)`,
				);
				return;
			}
			stopWatch();
			await emitSettled(current.cwd, pr, checks);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			updateStatus(current.ctx, `PR #${current.prNumber}: poll retry (${clipText(message, 40)})`);
		} finally {
			if (active === current) current.polling = false;
		}
	};

	pi.registerCommand("watch-pr", {
		description: "Watch PR checks and review bots in the background and wake on settle (/watch-pr [num|url|status|stop])",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed === "stop") {
				if (!active) {
					ctx.ui.notify("No active PR watch.", "info");
					return;
				}
				stopWatch(`Stopped watching PR #${active.prNumber}.`);
				return;
			}
			if (trimmed === "status") {
				ctx.ui.notify(
					active ? `Watching PR #${active.prNumber} (${active.prUrl}).` : "No active PR watch.",
					"info",
				);
				return;
			}

			stopWatch();
			const target = trimmed || undefined;
			let pr: PrSnapshot;
			try {
				pr = await fetchPrSnapshot(ctx.cwd, target);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Could not resolve PR: ${clipText(message, 160)}`, "warning");
				return;
			}

			const checks = classifyChecks(pr.statusCheckRollup);
			if (checks.total > 0 && checks.pending.length === 0) {
				ctx.ui.notify(`PR #${pr.number} checks already settled—fetching details.`, "info");
				await emitSettled(ctx.cwd, pr, checks);
				return;
			}

			const statusText =
				checks.total === 0
					? `PR #${pr.number}: waiting for checks…`
					: `PR #${pr.number}: ${checks.pending.length} pending (${checks.passed}✓ ${checks.failed.length}✗)`;
			updateStatus(ctx, statusText);
			ctx.ui.notify(`Watching PR #${pr.number} (${statusText}). Run /watch-pr stop to cancel.`, "info");

			const timer = setInterval(() => {
				void pollOnce();
			}, POLL_INTERVAL_MS);
			timer.unref?.();

			active = {
				cwd: ctx.cwd,
				target,
				prNumber: pr.number,
				prUrl: pr.url,
				headRefOid: pr.headRefOid,
				emptyCheckPolls: 0,
				polling: false,
				timer,
				ctx,
			};
		},
	});

	pi.on("session_start", (event) => {
		if (event.reason !== "reload") stopWatch();
	});
	pi.on("session_shutdown", () => stopWatch());
}
