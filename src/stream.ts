/**
 * Stream adapter: Claude Code CLI stream-json ↔ Pi's AssistantMessageEventStream.
 *
 * This is the equivalent of `claude-code-language-model.ts` in the opencode
 * plugin, simplified for Pi's direct streamSimple model.
 */

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type ToolCall,
	createAssistantMessageEventStream,
	calculateCost,
} from "@earendil-works/pi-ai";

import { PROVIDER_ID } from "./models.js";
import { appendSystemPrompt, serializeUserMessage, toolsForClaude } from "./message-builder.js";
import {
	buildCliArgs,
	buildSessionKey,
	buildSpawnEnv,
	deleteActiveProcess,
	deleteClaudeSessionId,
	getActiveProcess,
	getClaudeSessionId,
	setClaudeSessionId,
	spawnClaudeProcess,
} from "./session-manager.js";

/**
 * Stream-json message shape from the Claude CLI. Mirrors the opencode
 * plugin's `ClaudeStreamMessage`; we only need the subset that drives
 * our event translation.
 */
interface ClaudeStreamMessage {
	type: string;
	subtype?: string;
	event?: ClaudeStreamMessage;
	session_id?: string;
	request_id?: string;
	request?: {
		subtype?: string;
		tool_name?: string;
		tool_use_id?: string;
		input?: Record<string, unknown>;
	};
	message?: {
		role?: string;
		model?: string;
		stop_reason?: string;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_read_input_tokens?: number;
			cache_creation_input_tokens?: number;
		};
		content?: Array<{
			type: string;
			text?: string;
			thinking?: string;
			id?: string;
			name?: string;
			input?: unknown;
		}>;
	};
	index?: number;
	content_block?: {
		type: string;
		text?: string;
		id?: string;
		name?: string;
		input?: unknown;
		thinking?: string;
	};
	delta?: {
		type: string;
		text?: string;
		partial_json?: string;
		thinking?: string;
		signature?: string;
	};
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
	};
	total_cost_usd?: number;
	duration_ms?: number;
	result?: string;
	is_error?: boolean;
	num_turns?: number;
}

export interface ClaudeCodeStreamOptions {
	/** Path to the `claude` binary. */
	cliPath: string;
	/** Working directory for the spawned CLI. Resolved lazily. */
	cwd: string;
	/** Whether to pass --dangerously-skip-permissions. */
	skipPermissions: boolean;
	/** Forwarded to --permission-mode. */
	permissionMode?: string;
	/** Reasoning level (low/medium/high/xhigh/max/minimal). */
	reasoning?: string;
	/** thinkingDisplay value passed to --thinking-display. */
	thinkingDisplay?: "summarized" | "omitted" | "none";
	/** Disallowed tool names. */
	disallowedTools?: string[];
	/** Enable verbose logging to stderr. */
	debug?: boolean;
	/** Pi session id, used to keep one CLI process per Pi session. */
	piSessionId: string;
	/** Opencode/pi agent name, used to detect /compact and short-circuit. */
	agentName?: string;
	/** Compaction model override. */
	compactionModel?: string;
}

function isAskUserQuestionTool(name: string | undefined): boolean {
	if (!name) return false;
	const n = name.toLowerCase();
	return n === "askuserquestion" || n === "ask_user_question";
}

function formatAskUserQuestion(input: Record<string, unknown>): string {
	const anyInput = input as Record<string, any>;
	const questions: any[] = Array.isArray(anyInput?.questions) ? anyInput.questions : [];
	if (questions.length === 0) {
		const single = anyInput?.question ?? anyInput?.text;
		const q = typeof single === "string" && single.trim() ? single.trim() : "Question?";
		return `\n\n**${q}**\n\n_Reply with your answer to continue._\n\n`;
	}
	const out: string[] = ["\n\n"];
	const multiQ = questions.length > 1;
	questions.forEach((q, i) => {
		const text =
			(typeof q?.question === "string" && q.question.trim()) ||
			(typeof q?.text === "string" && q.text.trim()) ||
			"Question?";
		const header = typeof q?.header === "string" && q.header.trim() ? q.header.trim() : "";
		out.push(`**${multiQ ? `${i + 1}. ` : ""}${text}**`);
		if (header) out.push(` _(${header})_`);
		out.push("\n\n");
		const options: any[] = Array.isArray(q?.options) ? q.options : [];
		options.forEach((opt, j) => {
			const label =
				(typeof opt?.label === "string" && opt.label.trim()) ||
				(typeof opt === "string" && opt.trim()) ||
				`Option ${j + 1}`;
			const desc = typeof opt?.description === "string" && opt.description.trim() ? ` — ${opt.description.trim()}` : "";
			out.push(`${j + 1}. **${label}**${desc}\n`);
		});
		out.push(
			q?.multiSelect === true
				? "\n_Select one or more — reply with the numbers or labels._\n\n"
				: "\n_Reply with your choice (the number or label)._\n\n",
		);
	});
	return out.join("");
}

function mapStopReason(reason: string | undefined): StopReason {
	switch (reason) {
		case "end_turn":
		case "stop_sequence":
		case "pause_turn":
			return "stop";
		case "max_tokens":
			return "length";
		case "tool_use":
			return "toolUse";
		default:
			return "error";
	}
}

/**
 * True if the prompt has any user-side content after the last assistant
 * message. False when the prompt ends with an assistant message and
 * there is nothing for Claude to respond to. Matches the opencode
 * plugin's `hasNewUserContent` helper.
 */
function hasNewUserContent(messages: Context["messages"]): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") return false;
		if (msg.role === "toolResult") return true;
		if (msg.role === "user") {
			if (typeof msg.content === "string") return msg.content.trim().length > 0;
			for (const part of msg.content) {
				if (part.type === "text" && textOf(part).trim()) return true;
				if (part.type === "image") return true;
			}
		}
	}
	return false;
}

function textOf(part: { type: "text"; text: string }): string {
	return typeof part.text === "string" ? part.text : "";
}

function pickLastUserText(messages: Context["messages"]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "user") continue;
		if (typeof msg.content === "string") return msg.content.trim();
		const parts: string[] = [];
		for (const c of msg.content) {
			if (c.type === "text") {
				const t = textOf(c);
				if (t.trim()) parts.push(t);
			}
		}
		return parts.join(" ").trim();
	}
	return "";
}

function synthesizeTitle(messages: Context["messages"]): string {
	const source = pickLastUserText(messages).replace(/\s+/g, " ").trim();
	if (!source) return "New Session";
	const stop = new Set([
		"a", "an", "the", "and", "or", "but", "to", "for", "of", "in", "on", "at", "with",
		"can", "could", "would", "should", "please", "hi", "hello", "hey", "there", "you",
		"your", "this", "that", "is", "are", "was", "were", "be", "do", "does", "did",
	]);
	const words = source
		.split(/\s+/)
		.map((w) => w.trim())
		.filter(Boolean)
		.filter((w) => !stop.has(w.toLowerCase()));
	const picked = (words.length > 0 ? words : source.split(/\s+/).filter(Boolean))
		.slice(0, 6)
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(" ");
	return picked || "New Session";
}

/**
 * Map a Claude Code tool call into a name + input shape that Pi can
 * execute. The Claude CLI's built-in tools use PascalCase names and
 * snake_case fields (e.g. `file_path`, `old_string`); Pi's tools use
 * lowercase names and camelCase fields (e.g. `path`, `oldText`).
 *
 * The translation is best-effort: unknown names pass through
 * unchanged, and unknown input fields are dropped.
 */
function mapToolCall(
	name: string,
	input: unknown,
): { name: string; input: Record<string, unknown>; skip: boolean } {
	const INTERNAL = new Set([
		"ToolSearch",
		"Agent",
		"AskFollowupQuestion",
		"TaskList",
		"TaskGet",
		"TaskStop",
		"TaskCreate",
		"TaskUpdate",
		"WebSearch",
		"WebFetch",
		"NotebookEdit",
	]);
	if (INTERNAL.has(name)) {
		return { name, input: (input as Record<string, unknown>) ?? {}, skip: true };
	}

	if (name.startsWith("mcp__")) {
		const parts = name.slice(5).split("__");
		if (parts.length >= 2) {
			return { name: `${parts[0]}_${parts.slice(1).join("_")}`, input: (input as Record<string, unknown>) ?? {}, skip: false };
		}
	}

	const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;

	switch (name) {
		case "Bash": {
			const out: Record<string, unknown> = { command: raw.command };
			if (typeof raw.timeout === "number") out.timeout = raw.timeout;
			return { name: "bash", input: out, skip: false };
		}
		case "Read": {
			const out: Record<string, unknown> = { path: raw.file_path ?? raw.path };
			if (typeof raw.offset === "number") out.offset = raw.offset;
			if (typeof raw.limit === "number") out.limit = raw.limit;
			return { name: "read", input: out, skip: false };
		}
		case "Write": {
			return {
				name: "write",
				input: { path: raw.file_path ?? raw.path, content: raw.content },
				skip: false,
			};
		}
		case "Edit": {
			const path = raw.file_path ?? raw.path;
			if (raw.old_string !== undefined && raw.new_string !== undefined) {
				return {
					name: "edit",
					input: {
						path,
						edits: [
							{
								oldText: raw.old_string,
								newText: raw.new_string,
							},
						],
					},
					skip: false,
				};
			}
			// Fall through: pass-through if structure unexpected.
			return { name: "edit", input: raw, skip: false };
		}
		case "Glob":
			return { name: "find", input: { pattern: raw.pattern, path: raw.path }, skip: false };
		case "Grep":
			return {
				name: "grep",
				input: { pattern: raw.pattern, path: raw.path, include: raw.include },
				skip: false,
			};
		case "LS":
			return { name: "ls", input: { path: raw.path }, skip: false };
		case "TodoWrite": {
			const todos = Array.isArray(raw.todos)
				? (raw.todos as any[]).map((t, i) => ({
						content: t?.content ?? "",
						status: t?.status ?? "pending",
						priority: t?.priority ?? "medium",
						id: t?.id ?? `todo_${Date.now()}_${i}`,
					}))
				: [];
			return { name: "todowrite", input: { todos }, skip: false };
		}
		default:
			// Unknown tool — pass through unchanged so Pi can decide.
			return { name, input: raw, skip: false };
	}
}

/**
 * Build the stream function for the Claude Code provider.
 *
 * The returned function is a `streamSimple` implementation suitable for
 * `pi.registerProvider({ api: "...", streamSimple })`. It spawns a long-
 * lived Claude CLI process, writes the user message to its stdin, then
 * forwards each line of stream-json stdout to Pi as the appropriate
 * event (text/thinking/toolcall/usage/done).
 */
export function createStreamClaudeCode(
	defaults: Omit<ClaudeCodeStreamOptions, "piSessionId">,
): (model: Model<"claude-code">, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream {
	return function streamClaudeCode(model, context, options) {
		const stream = createAssistantMessageEventStream();
		const piSessionId = options?.sessionId ?? "default";
		const opts: ClaudeCodeStreamOptions = { ...defaults, piSessionId };

		// Kick off async work; the function returns immediately so the
		// caller can await the stream's result() promise.
		void runStream(stream, model, context, options ?? {}, opts).catch((err) => {
			if (process.env.PI_CLAUDE_CODE_DEBUG) {
				console.error("[pi-claude-code] stream error:", err);
			}
			// We push the error into the stream so callers awaiting
			// stream.result() see it.
			const partial: AssistantMessage = makeAssistantMessage(model);
			partial.stopReason = "error";
			partial.errorMessage = err instanceof Error ? err.message : String(err);
			stream.push({ type: "error", reason: "error", error: partial });
			stream.end();
		});

		return stream;
	};
}

function makeAssistantMessage(model: Model<"claude-code">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function runStream(
	stream: AssistantMessageEventStream,
	model: Model<"claude-code">,
	context: Context,
	options: SimpleStreamOptions,
	opts: ClaudeCodeStreamOptions,
): Promise<void> {
	const output: AssistantMessage = makeAssistantMessage(model);
	stream.push({ type: "start", partial: output });

	// Pi's per-request model: there's no concept of agent-name routing
	// like opencode's `chat.params` hook. The "no-tools" path is
	// detected by an empty `context.tools` array AND a single user
	// message: Pi uses this for title synthesis.
	const noToolsMode = !context.tools || context.tools.length === 0;

	// Short-circuit empty / completed conversations.
	if (!hasNewUserContent(context.messages)) {
		output.stopReason = "stop";
		stream.push({ type: "done", reason: "stop", message: output });
		stream.end(output);
		return;
	}

	// Title synthesis: render a short label from the latest user text
	// and return immediately. This matches the opencode plugin's
	// behavior of avoiding a network roundtrip when the caller is just
	// asking the model for a session name.
	if (noToolsMode && context.messages.length <= 1) {
		const textId = output.content.length;
		output.content.push({ type: "text", text: "" });
		stream.push({ type: "text_start", contentIndex: textId, partial: output });
		const title = synthesizeTitle(context.messages);
		output.content[textId] = { type: "text", text: title };
		stream.push({ type: "text_delta", contentIndex: textId, delta: title, partial: output });
		stream.push({ type: "text_end", contentIndex: textId, content: title, partial: output });
		output.stopReason = "stop";
		stream.push({ type: "done", reason: "stop", message: output });
		stream.end(output);
		return;
	}

	const effectiveModelId =
		opts.agentName === "compaction" && opts.compactionModel ? opts.compactionModel : model.id;
	const sessionKey = buildSessionKey(opts.cwd, effectiveModelId, opts.piSessionId);

	// /compact gets a fresh, short-lived process — don't reuse cached state
	if (opts.agentName === "compaction") {
		deleteActiveProcess(sessionKey);
		deleteClaudeSessionId(sessionKey);
	}

	// For a brand new conversation (no prior user/assistant messages
	// beyond the first user), clear any stale session/process so the
	// CLI doesn't resume an unrelated context.
	const hasPriorConversation =
		context.messages.filter((m) => m.role === "user" || m.role === "assistant").length > 1;
	if (!hasPriorConversation) {
		deleteClaudeSessionId(sessionKey);
		deleteActiveProcess(sessionKey);
	}

	const existingSession = getClaudeSessionId(sessionKey);
	let activeProcess = getActiveProcess(sessionKey);

	// If the prior process died (e.g. session-id conflict from a fresh
	// start with the cached id), drop the stale id and start over.
	if (!activeProcess) {
		deleteClaudeSessionId(sessionKey);
	}

	const includeHistoryContext = !existingSession && !activeProcess && hasPriorConversation;

	const userMsg = serializeUserMessage(context, {
		reasoning: opts.reasoning,
		includeHistoryContext,
	});

	// Write the append-system-prompt file (best effort). The Claude CLI
	// already prepends its own Claude Code system prompt; this just
	// tacks Pi's on top.
	let systemPromptFile: string | undefined;
	const sysPrompt = appendSystemPrompt(context);
	if (sysPrompt.trim()) {
		systemPromptFile = join(tmpdir(), `pi-claude-code-sys-${randomUUID()}.txt`);
		try {
			await writeFile(systemPromptFile, sysPrompt, "utf8");
		} catch {
			systemPromptFile = undefined;
		}
	}

	// Spawn a new process if we don't have a live one for this key. The
	// session id we pass only matters on the FIRST spawn of a new chat;
	// subsequent calls in the same session reuse the live process and
	// never re-send the session id (the CLI keeps it).
	if (!activeProcess) {
		const cliArgs = buildCliArgs({
			sessionId: existingSession,
			includeSessionId: !!existingSession,
			model: effectiveModelId,
			permissionMode: opts.permissionMode,
			appendSystemPromptFile: systemPromptFile,
			skipPermissions: opts.skipPermissions,
			thinking: opts.reasoning ? "enabled" : undefined,
			thinkingDisplay: opts.thinkingDisplay === "none" ? undefined : opts.thinkingDisplay,
			disallowedTools: opts.disallowedTools,
		});

		activeProcess = spawnClaudeProcess({
			cliPath: opts.cliPath,
			cliArgs,
			cwd: opts.cwd,
			sessionKey,
			env: buildSpawnEnv(),
			systemPromptFile,
		});
	}

	// Tool-call streaming state, indexed by Claude's content-block index.
	const toolStreams = new Map<number, { id: string; name: string; inputJson: string }>();
	let finalReason: StopReason = "stop";
	let resultCaptured = false;

	const finishWith = (reason: StopReason) => {
		if (resultCaptured) return;
		resultCaptured = true;
		finalReason = reason;
		output.stopReason = reason;
		stream.push({
			type: reason === "toolUse" ? "done" : reason === "length" ? "done" : reason === "error" || reason === "aborted" ? "error" : "done",
			reason: reason === "error" || reason === "aborted" ? reason : (reason as "stop" | "length" | "toolUse"),
			message: reason === "error" || reason === "aborted" ? output : output,
			error: reason === "error" || reason === "aborted" ? output : undefined,
		} as any);
		// Keep the long-lived process alive across turns so the CLI
		// retains its native conversation state. The next call in the
		// same Pi session will find the cached process and feed its
		// next turn into the same stdin. The process is reaped on
		// session shutdown (see index.ts) or by the LRU cap.
		stream.end(output);
	};

	const cleanup = () => {
		try {
			activeProcess.proc.kill();
		} catch {
			// already dead
		}
	};

	const handleLine = (line: string) => {
		if (!line.trim()) return;
		let outer: ClaudeStreamMessage;
		try {
			outer = JSON.parse(line);
		} catch {
			return;
		}

		// Unwrap stream_event envelope (--include-partial-messages).
		const msg: ClaudeStreamMessage =
			outer.type === "stream_event" && outer.event
				? { ...outer.event, session_id: outer.session_id ?? outer.event.session_id }
				: outer;

		if (outer.type === "stream_event") {
			// continue
		}

		// Session-id bookkeeping.
		if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
			setClaudeSessionId(sessionKey, msg.session_id);
		}
		if (msg.session_id && !getClaudeSessionId(sessionKey)) {
			setClaudeSessionId(sessionKey, msg.session_id);
		}

		// AskUserQuestion → render as text so the user can see and answer.
		if (
			msg.type === "content_block_start" &&
			msg.content_block?.type === "tool_use" &&
			isAskUserQuestionTool(msg.content_block.name) &&
			msg.index !== undefined
		) {
			// Reserve the slot but mark it as skip; we'll emit the text below.
			toolStreams.set(msg.index, { id: msg.content_block.id!, name: msg.content_block.name!, inputJson: "" });
		}

		if (msg.type === "content_block_start" && msg.content_block && msg.index !== undefined) {
			if (msg.content_block.type === "text") {
				const idx = output.content.length;
				output.content.push({ type: "text", text: "" });
				stream.push({ type: "text_start", contentIndex: idx, partial: output });
			} else if (msg.content_block.type === "thinking") {
				const idx = output.content.length;
				output.content.push({ type: "thinking", thinking: "" });
				stream.push({ type: "thinking_start", contentIndex: idx, partial: output });
			} else if (msg.content_block.type === "tool_use" && msg.content_block.id && msg.content_block.name) {
				if (isAskUserQuestionTool(msg.content_block.name)) {
					// Handled separately when the block stops; skip toolcall_start.
				} else {
					// Reserve a slot so the partial-json deltas can be routed
					// to the right block. We don't push the toolcall_start
					// event until the full input is parsed at content_block_stop
					// so the final name and arguments are consistent.
					toolStreams.set(msg.index, {
						id: msg.content_block.id,
						name: msg.content_block.name,
						inputJson: "",
					});
				}
			}
		}

		if (msg.type === "content_block_delta" && msg.delta && msg.index !== undefined) {
			if (msg.delta.type === "text_delta" && msg.delta.text) {
				const idx = findContentIndex(output, "text");
				if (idx >= 0) {
					(output.content[idx] as { type: "text"; text: string }).text += msg.delta.text;
					stream.push({ type: "text_delta", contentIndex: idx, delta: msg.delta.text, partial: output });
				}
			} else if (msg.delta.type === "thinking_delta" && msg.delta.thinking) {
				const idx = findContentIndex(output, "thinking");
				if (idx >= 0) {
					(output.content[idx] as { type: "thinking"; thinking: string }).thinking += msg.delta.thinking;
					stream.push({ type: "thinking_delta", contentIndex: idx, delta: msg.delta.thinking, partial: output });
				}
			} else if (msg.delta.type === "input_json_delta" && msg.delta.partial_json) {
				const tc = toolStreams.get(msg.index);
				if (tc) {
					tc.inputJson += msg.delta.partial_json;
				}
			} else if (msg.delta.type === "signature_delta") {
				// ignore — opaque encrypted thinking metadata
			}
		}

		if (msg.type === "content_block_stop" && msg.index !== undefined) {
			const tc = toolStreams.get(msg.index);
			if (tc) {
				if (isAskUserQuestionTool(tc.name)) {
					// Render the question as visible text and skip the tool call.
					let args: Record<string, unknown> = {};
					try {
						args = tc.inputJson ? JSON.parse(tc.inputJson) : {};
					} catch {
						args = {};
					}
					const text = formatAskUserQuestion(args);
					const idx = output.content.length;
					output.content.push({ type: "text", text });
					stream.push({ type: "text_start", contentIndex: idx, partial: output });
					stream.push({ type: "text_delta", contentIndex: idx, delta: text, partial: output });
					stream.push({ type: "text_end", contentIndex: idx, content: text, partial: output });
				} else {
					let args: unknown = {};
					try {
						args = tc.inputJson ? JSON.parse(tc.inputJson) : {};
					} catch {
						args = {};
					}
					const mapped = mapToolCall(tc.name, args);
					if (!mapped.skip) {
						const toolCall: ToolCall = {
							type: "toolCall",
							id: tc.id,
							name: mapped.name,
							arguments: mapped.input,
						};
						const idx = output.content.length;
						output.content.push(toolCall);
						stream.push({
							type: "toolcall_end",
							contentIndex: idx,
							toolCall,
							partial: output,
						});
					}
				}
				toolStreams.delete(msg.index);
			}
		}

		if (msg.type === "message_delta" && msg.message?.stop_reason) {
			finalReason = mapStopReason(msg.message.stop_reason);
		}

		if (msg.type === "message_delta" && msg.usage) {
			output.usage.input = msg.usage.input_tokens ?? output.usage.input;
			output.usage.output = msg.usage.output_tokens ?? output.usage.output;
			output.usage.cacheRead = msg.usage.cache_read_input_tokens ?? output.usage.cacheRead;
			output.usage.cacheWrite = msg.usage.cache_creation_input_tokens ?? output.usage.cacheWrite;
			output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
			calculateCost(model, output.usage);
		}

		if (msg.type === "message_stop" || msg.type === "message_delta") {
			// close any open text/thinking blocks
			for (let i = 0; i < output.content.length; i++) {
				const block = output.content[i];
				if (block.type === "text") {
					stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: output });
				} else if (block.type === "thinking") {
					stream.push({ type: "thinking_end", contentIndex: i, content: block.thinking, partial: output });
				}
			}
		}

		if (msg.type === "result") {
			if (msg.session_id) setClaudeSessionId(sessionKey, msg.session_id);
			if (msg.usage) {
				output.usage.input = msg.usage.input_tokens ?? output.usage.input;
				output.usage.output = msg.usage.output_tokens ?? output.usage.output;
				output.usage.cacheRead = msg.usage.cache_read_input_tokens ?? output.usage.cacheRead;
				output.usage.cacheWrite = msg.usage.cache_creation_input_tokens ?? output.usage.cacheWrite;
				output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
				calculateCost(model, output.usage);
			}
			if (typeof msg.total_cost_usd === "number") {
				output.usage.cost.total = msg.total_cost_usd;
			}
			if (msg.is_error) {
				finalReason = "error";
				if (typeof msg.result === "string" && msg.result.trim() && !outputTextOf(output)) {
					// Surface the error string as a final text block so the
					// user actually sees it.
					const idx = output.content.length;
					output.content.push({ type: "text", text: msg.result });
					stream.push({ type: "text_start", contentIndex: idx, partial: output });
					stream.push({ type: "text_delta", contentIndex: idx, delta: msg.result, partial: output });
					stream.push({ type: "text_end", contentIndex: idx, content: msg.result, partial: output });
				}
			}
			finishWith(finalReason);
		}
	};

	// Wire line events.
	activeProcess.lineEmitter.on("line", handleLine);
	activeProcess.lineEmitter.on("close", () => {
		if (!resultCaptured) {
			finishWith("error");
		}
	});

	// Surface process errors.
	activeProcess.proc.on("error", (err) => {
		output.errorMessage = err.message;
		finishWith("error");
	});

	// Abort handling.
	if (options.signal) {
		const onAbort = () => {
			output.stopReason = "aborted";
			cleanup();
			finishWith("aborted");
		};
		if (options.signal.aborted) {
			onAbort();
			return;
		}
		options.signal.addEventListener("abort", onAbort, { once: true });
	}

	// Write the user message to the CLI's stdin. We do NOT close stdin
	// after writing — the CLI keeps the process alive across turns and
	// expects more messages on stdin. Each user turn is one JSON line.
	try {
		activeProcess.proc.stdin?.write(userMsg + "\n");
	} catch (err) {
		output.errorMessage = err instanceof Error ? err.message : String(err);
		finishWith("error");
	}
}

function findContentIndex(output: AssistantMessage, type: "text" | "thinking"): number {
	// The CLI streams blocks in declaration order; the last block of the
	// requested type is the one currently being written to.
	for (let i = output.content.length - 1; i >= 0; i--) {
		if (output.content[i].type === type) return i;
	}
	return -1;
}

function outputTextOf(output: AssistantMessage): string {
	let s = "";
	for (const c of output.content) {
		if (c.type === "text") s += c.text;
	}
	return s;
}

// Ensure the API name "claude-code" is exposed to TypeScript users who
// import the Model generic from pi-ai.
export type ClaudeCodeApi = "claude-code";

// Re-export PROVIDER_ID for the entry point.
export { PROVIDER_ID };
