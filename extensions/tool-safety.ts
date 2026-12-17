import {
	createBashToolDefinition,
	isEditToolResult,
	isReadToolResult,
	isToolCallEventType,
	isWriteToolResult,
	type BashToolDetails,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type, type Static } from "typebox";

const unicodeSpaces = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export const DEFAULT_MAX_BASH_OUTPUT_CHARS = 12_000;
export const EDIT_DIFF_MAX_CHARS = 3_000;
const MAX_FULL_OUTPUT_READ_BYTES = 4 * 1024 * 1024;

export interface ToolSafetyOptions {
	defaultBashTimeoutSeconds?: number;
	maxBashOutputChars?: number;
}

export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) {
				if (parts[i] !== "") return parts[i]!;
			}
			return "";
		})
		.join("\n");
}

export function countLines(text: string): number {
	return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Keep 1/3 head and 2/3 tail on line boundaries so both early and late errors survive truncation.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget;
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
		tailStart = text.length - tailBudget;
	} else {
		tailStart += 1;
	}
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted =
		totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

interface BashStructuredContent {
	output?: unknown;
	exit_code?: unknown;
}

async function readBashRawOutput(result: {
	content: Array<{ type: string; text?: string }>;
	details: BashToolDetails | undefined;
	structuredContent?: unknown;
}): Promise<{ rawOutput: string; fullOutputPath?: string; exitCode?: number }> {
	const structured =
		result.structuredContent && typeof result.structuredContent === "object"
			? (result.structuredContent as BashStructuredContent)
			: undefined;
	const exitCode = typeof structured?.exit_code === "number" ? structured.exit_code : undefined;
	const fullOutputPath = typeof result.details?.fullOutputPath === "string" ? result.details.fullOutputPath : undefined;

	if (fullOutputPath) {
		try {
			const info = await stat(fullOutputPath);
			if (info.size <= MAX_FULL_OUTPUT_READ_BYTES) {
				const rawOutput = await readFile(fullOutputPath, "utf8");
				return { rawOutput, fullOutputPath, exitCode };
			}
		} catch {}
	}

	if (typeof structured?.output === "string") {
		return { rawOutput: structured.output, fullOutputPath, exitCode };
	}

	const firstText = result.content.find((block) => block.type === "text" && typeof block.text === "string")?.text ?? "";
	return { rawOutput: firstText, fullOutputPath, exitCode };
}

async function formatBashResult<
	TResult extends {
		content: Array<{ type: string; text?: string }>;
		details: BashToolDetails | undefined;
		structuredContent?: unknown;
		isError?: boolean;
	},
>(result: TResult, maxOutputChars: number) {
	const { rawOutput, fullOutputPath: existingFullPath, exitCode } = await readBashRawOutput(result);
	const collapsed = collapseCarriageReturns(rawOutput);

	let fullOutputPath = existingFullPath;
	let outputText = collapsed;
	if (collapsed.length > maxOutputChars) {
		if (!fullOutputPath) {
			fullOutputPath = join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
			await writeFile(fullOutputPath, rawOutput, "utf8");
		}
		outputText = truncateMiddle(collapsed, maxOutputChars, fullOutputPath).text;
	}

	const body = outputText.trim() === "" ? "(no output)" : outputText.replace(/\n+$/, "");
	const finalText = exitCode !== undefined && exitCode !== 0 ? `${body}\n\nCommand exited with code ${exitCode}` : body;
	const details: BashToolDetails | undefined =
		fullOutputPath && result.details?.fullOutputPath !== fullOutputPath
			? { ...(result.details ?? {}), fullOutputPath }
			: result.details;

	return {
		...result,
		content: [{ type: "text" as const, text: finalText }],
		details,
	};
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: `Timeout in seconds (default ${DEFAULT_BASH_TIMEOUT_SECONDS})` })),
	cwd: Type.Optional(Type.String({ description: "Working directory for this command" })),
});

type BashInput = Static<typeof bashSchema>;

function resolvePath(path: string, cwd: string): string {
	let normalized = path.replace(unicodeSpaces, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (normalized === "~") return homedir();
	if (normalized.startsWith("~/")) return resolve(homedir(), normalized.slice(2));
	if (normalized.startsWith("file://")) return fileURLToPath(normalized);
	return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function isAbort(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.message === "Command aborted" || error.message.endsWith("\n\nCommand aborted");
}

export default function registerToolSafety(pi: ExtensionAPI, options: ToolSafetyOptions = {}) {
	const defaultBashTimeoutSeconds =
		typeof options?.defaultBashTimeoutSeconds === "number"
			? options.defaultBashTimeoutSeconds
			: DEFAULT_BASH_TIMEOUT_SECONDS;
	const maxBashOutputChars =
		typeof options?.maxBashOutputChars === "number" && options.maxBashOutputChars > 0
			? options.maxBashOutputChars
			: DEFAULT_MAX_BASH_OUTPUT_CHARS;
	let failedFingerprint: string | undefined;
	let consecutiveFailures = 0;

	const resetFailures = () => {
		failedFingerprint = undefined;
		consecutiveFailures = 0;
	};

	pi.on("agent_start", resetFailures);
	pi.on("session_start", resetFailures);
	pi.on("session_tree", resetFailures);

	pi.registerTool({
		name: "bash",
		label: "bash",
		description:
			"Execute a bash command. Use cwd to run it from a specific working directory without an inline cd.",
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: [
			"You can inspect PI_* environment variables for current model and session details.",
			"Use the bash cwd field when a command targets a repository or directory other than the session working directory.",
		],
		parameters: bashSchema,
		async execute(toolCallId, params: BashInput, signal, onUpdate, ctx) {
			const commandCwd = params.cwd ? resolvePath(params.cwd, ctx.cwd) : ctx.cwd;
			const fingerprint = `${commandCwd}\0${params.command.trim()}`;

			if (failedFingerprint !== fingerprint) {
				failedFingerprint = fingerprint;
				consecutiveFailures = 0;
			}
			if (consecutiveFailures >= 2) {
				throw new Error(
					"Blocked a third consecutive identical failed bash command. Change the command or working directory, inspect the failure, or report the blocker.",
				);
			}

			const base = createBashToolDefinition(ctx.cwd, {
				spawnHook: (spawn) => ({ ...spawn, cwd: commandCwd }),
			});
			try {
				const result = await base.execute(
					toolCallId,
					{ command: params.command, timeout: params.timeout ?? defaultBashTimeoutSeconds },
					signal,
					onUpdate,
					ctx,
				);
				if (result.isError) consecutiveFailures += 1;
				else resetFailures();
				return await formatBashResult(result, maxBashOutputChars);
			} catch (error) {
				if (!isAbort(error)) consecutiveFailures += 1;
				if (error instanceof Error && error.message.includes("\r")) {
					error.message = collapseCarriageReturns(error.message);
				}
				throw error;
			}
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") resetFailures();
		if (!isToolCallEventType("write", event)) return;

		const target = resolvePath(event.input.path, ctx.cwd);
		try {
			if (!(await lstat(target)).isSymbolicLink()) return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}

		return {
			block: true,
			reason: `Refusing to write through symbolic link: ${event.input.path}. Remove or replace the link explicitly first.`,
		};
	});

	pi.on("tool_result", (event) => {
		if (event.isError) return;

		if (isEditToolResult(event)) {
			const diff = event.details?.diff;
			if (typeof diff !== "string" || diff.length === 0) return;
			const snippet =
				diff.length > EDIT_DIFF_MAX_CHARS
					? `${diff.slice(0, EDIT_DIFF_MAX_CHARS)}\n[... diff truncated; read the file to see the rest]`
					: diff;
			const firstText = event.content.find((block) => block.type === "text")?.text ?? "Edited file.";
			return {
				content: [{ type: "text", text: `${firstText}\nChanged lines (- old, + new):\n${snippet}` }],
			};
		}

		if (isReadToolResult(event)) {
			const path = typeof event.input.path === "string" ? event.input.path : undefined;
			if (!path) return;
			let changed = false;
			const content = event.content.map((block) => {
				if (block.type === "text" && block.text.startsWith("Read image file [")) {
					changed = true;
					return { ...block, text: block.text.replace(/^Read image file \[/, `Image ${path} [`) };
				}
				return block;
			});
			return changed ? { content } : undefined;
		}

		if (isWriteToolResult(event)) {
			const path = typeof event.input.path === "string" ? event.input.path : undefined;
			const fileContent = typeof event.input.content === "string" ? event.input.content : undefined;
			if (path === undefined || fileContent === undefined) return;
			const lines = countLines(fileContent);
			const bytes = Buffer.byteLength(fileContent, "utf8");
			return {
				content: [{ type: "text", text: `Wrote ${path} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).` }],
			};
		}
	});
}
