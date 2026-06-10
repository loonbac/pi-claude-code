/**
 * Long-lived Claude Code CLI subprocess management.
 *
 * Mirrors the role of `session-manager.ts` from the opencode plugin:
 * keeps one `claude` process alive per (cwd, model, session) tuple so
 * the model retains its native context across turns within a chat.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { unlink } from "node:fs/promises";

export interface ActiveProcess {
	proc: ChildProcess;
	lineEmitter: EventEmitter;
	sessionId?: string;
	/** Temp file holding --append-system-prompt-file content, unlinked on exit. */
	systemPromptFile?: string;
}

/**
 * One active CLI process per session key. Keyed by composite
 * `(cwd, model, pi-session-id)` so different chats get isolated
 * processes and don't race for the same stdin/stdout.
 */
const activeProcesses = new Map<string, ActiveProcess>();

/** Claude session id returned by the CLI, keyed by our session key. */
const claudeSessions = new Map<string, string>();

/** Cap on live CLI subprocesses. */
const MAX_ACTIVE_PROCESSES = 16;

function touch(key: string): void {
	const existing = activeProcesses.get(key);
	if (existing) {
		activeProcesses.delete(key);
		activeProcesses.set(key, existing);
	}
}

function evictIfNeeded(): void {
	while (activeProcesses.size >= MAX_ACTIVE_PROCESSES) {
		const oldestKey = activeProcesses.keys().next().value;
		if (!oldestKey) break;
		deleteActiveProcess(oldestKey);
	}
}

export function getActiveProcess(key: string): ActiveProcess | undefined {
	const ap = activeProcesses.get(key);
	if (ap) touch(key);
	return ap;
}

export function deleteActiveProcess(key: string): void {
	const ap = activeProcesses.get(key);
	if (ap) {
		try {
			ap.proc.kill();
		} catch {
			// already dead
		}
		activeProcesses.delete(key);
	}
}

export function getClaudeSessionId(key: string): string | undefined {
	return claudeSessions.get(key);
}

export function setClaudeSessionId(key: string, sessionId: string): void {
	claudeSessions.set(key, sessionId);
}

export function deleteClaudeSessionId(key: string): void {
	claudeSessions.delete(key);
}

/** Build a session key from the call's identity. */
export function buildSessionKey(cwd: string, modelId: string, sessionId: string): string {
	return `${cwd}::${modelId}::${sessionId}`;
}

export interface SpawnOptions {
	cliPath: string;
	cliArgs: string[];
	cwd: string;
	sessionKey: string;
	env?: Record<string, string | undefined>;
	systemPromptFile?: string;
}

export function spawnClaudeProcess(opts: SpawnOptions): ActiveProcess {
	evictIfNeeded();

	const proc = spawn(opts.cliPath, opts.cliArgs, {
		cwd: opts.cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: opts.env ?? process.env,
		shell: process.platform === "win32",
	});

	const lineEmitter = new EventEmitter();
	lineEmitter.setMaxListeners(50);

	const rl = createInterface({ input: proc.stdout! });
	rl.on("line", (line: string) => {
		lineEmitter.emit("line", line);
	});
	rl.on("close", () => {
		lineEmitter.emit("close");
	});

	const ap: ActiveProcess = {
		proc,
		lineEmitter,
		systemPromptFile: opts.systemPromptFile,
	};
	activeProcesses.set(opts.sessionKey, ap);

	// Baseline 'error' listener so Node doesn't throw on intermittent errors
	proc.on("error", () => {
		// Real error reporting is handled by the consumer's line listener;
		// we just need this so the process error doesn't crash the host.
	});

	proc.on("exit", () => {
		activeProcesses.delete(opts.sessionKey);
		if (opts.systemPromptFile) {
			void unlink(opts.systemPromptFile).catch(() => {});
		}
	});

	proc.stderr?.on("data", () => {
		// stderr is consumed to prevent backpressure; details aren't surfaced.
	});

	return ap;
}

export interface BuildCliArgsOptions {
	/** Existing claude session id, if any, for `--session-id` to resume. */
	sessionId?: string;
	/** Whether to include `--session-id` flag (set false for fresh sessions). */
	includeSessionId: boolean;
	model?: string;
	permissionMode?: string;
	appendSystemPromptFile?: string;
	skipPermissions: boolean;
	thinking?: "enabled" | "disabled";
	thinkingDisplay?: "summarized" | "omitted";
	disallowedTools?: string[];
}

/**
 * Build the argv list for `claude` invocations.
 *
 * Always uses `--print --output-format stream-json --input-format stream-json
 * --include-partial-messages --verbose` to enable streaming with full
 * content-block granularity. We don't pass `--bare` because it disables
 * `--verbose`, which is required for stream-json output.
 */
export function buildCliArgs(opts: BuildCliArgsOptions): string[] {
	const args: string[] = [
		"--print",
		"--output-format",
		"stream-json",
		"--input-format",
		"stream-json",
		"--include-partial-messages",
		"--verbose",
	];

	if (opts.model) {
		args.push("--model", opts.model);
	}

	if (opts.permissionMode) {
		args.push("--permission-mode", opts.permissionMode);
	}

	if (opts.includeSessionId && opts.sessionId) {
		args.push("--session-id", opts.sessionId);
	}

	if (opts.thinking) {
		args.push("--thinking", opts.thinking);
	}

	if (opts.thinkingDisplay) {
		args.push("--thinking-display", opts.thinkingDisplay);
	}

	if (opts.appendSystemPromptFile) {
		args.push("--append-system-prompt-file", opts.appendSystemPromptFile);
	}

	if (opts.disallowedTools && opts.disallowedTools.length > 0) {
		args.push("--disallowedTools", ...opts.disallowedTools);
	}

	if (opts.skipPermissions) {
		args.push("--dangerously-skip-permissions");
	}

	return args;
}

/**
 * Build the env for a spawned Claude CLI. The Claude CLI uses its
 * configured auth, so we just pass through. We pin `TERM` to a sane
 * value to avoid a few terminal-detection code paths in the CLI
 * hanging on `isatty`.
 */
export function buildSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...baseEnv, TERM: "xterm-256color" };
	return env;
}

/** Test-only helper. Wipes all live processes. */
export function _resetSessionState(): void {
	for (const ap of activeProcesses.values()) {
		try {
			ap.proc.kill();
		} catch {
			// ignore
		}
	}
	activeProcesses.clear();
	claudeSessions.clear();
}
