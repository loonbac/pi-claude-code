/**
 * Build a Claude Code stream-json user message from Pi's `Context`.
 *
 * Claude Code's stream-json input format is the same as the Anthropic
 * Messages API, but with a wrapper envelope:
 *
 * ```json
 * {
 *   "type": "user",
 *   "message": { "role": "user", "content": [ ... ] }
 * }
 * ```
 *
 * Pi's `Context` is a flat list of `Message`s. To keep things simple and
 * match the behavior of the opencode plugin, we render the *last* user
 * message in full (with text + images) and turn earlier messages into a
 * compact transcript preamble so the model can see the prior context.
 */

import type { Context, Message, TextContent, ImageContent, Tool } from "@earendil-works/pi-ai";
import { REASONING_KEYWORDS } from "./models.js";

const SUPPORTED_IMAGE_MIME = new Set([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
]);

interface ImageBlock {
	type: "image";
	source: { type: "base64"; media_type: string; data: string };
}

interface TextBlock {
	type: "text";
	text: string;
}

interface ToolUseBlock {
	type: "tool_use";
	id: string;
	name: string;
	input: unknown;
}

interface ToolResultBlock {
	type: "tool_result";
	tool_use_id: string;
	content: string | Array<{ type: "text"; text: string }>;
	is_error?: boolean;
}

type ContentBlock = TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock;

function toImageBlock(part: ImageContent): ImageBlock | null {
	if (!SUPPORTED_IMAGE_MIME.has(part.mimeType)) {
		return null;
	}
	return {
		type: "image",
		source: {
			type: "base64",
			media_type: part.mimeType,
			data: part.data,
		},
	};
}

function textOf(part: TextContent | { type: "text"; text: string }): string {
	return typeof part.text === "string" ? part.text : "";
}

function getToolResultText(msg: Extract<Message, { role: "toolResult" }>): string {
	const parts: string[] = [];
	for (const c of msg.content) {
		if (c.type === "text") parts.push(c.text);
	}
	return parts.join("\n");
}

/**
 * Convert a single Pi message into Claude content blocks.
 *
 * - `user` with string content: a single text block.
 * - `user` with array content: each text/image part becomes a block.
 * - `assistant` with `toolCall` parts: each becomes a `tool_use` block.
 *   Text and thinking parts become text blocks.
 * - `toolResult`: one `tool_result` block referencing the call.
 */
function messageToBlocks(msg: Message): ContentBlock[] {
	if (msg.role === "user") {
		if (typeof msg.content === "string") {
			return msg.content.trim() ? [{ type: "text", text: msg.content }] : [];
		}
		const blocks: ContentBlock[] = [];
		for (const part of msg.content) {
			if (part.type === "text") {
				const t = textOf(part);
				if (t.trim()) blocks.push({ type: "text", text: t });
			} else if (part.type === "image") {
				const img = toImageBlock(part);
				if (img) blocks.push(img);
			}
		}
		return blocks;
	}

	if (msg.role === "assistant") {
		const blocks: ContentBlock[] = [];
		for (const part of msg.content) {
			if (part.type === "text") {
				const t = textOf(part);
				if (t.trim()) blocks.push({ type: "text", text: t });
			} else if (part.type === "thinking") {
				// Skip thinking blocks in transcript rendering: the model
				// doesn't need its own prior thoughts replayed to it.
			} else if (part.type === "toolCall") {
				blocks.push({
					type: "tool_use",
					id: part.id,
					name: part.name,
					input: part.arguments,
				});
			}
		}
		return blocks;
	}

	if (msg.role === "toolResult") {
		return [
			{
				type: "tool_result",
				tool_use_id: msg.toolCallId,
				content: getToolResultText(msg),
				is_error: msg.isError || undefined,
			},
		];
	}

	return [];
}

/**
 * Render the conversation so far (everything except the final user
 * message) as a markdown transcript for inclusion in the user message.
 * Keeps token usage predictable by clipping long tool results.
 */
function renderTranscript(messages: Message[]): string | null {
	const MAX_TOOL_RESULT_CHARS = 8_000;
	const MAX_TRANSCRIPT_CHARS = 60_000;
	const parts: string[] = [];

	for (const msg of messages) {
		if (msg.role === "user") {
			let text = "";
			if (typeof msg.content === "string") {
				text = msg.content;
			} else {
				const chunks: string[] = [];
				for (const c of msg.content) {
					if (c.type === "text") chunks.push(textOf(c));
				}
				text = chunks.join("\n");
			}
			if (text.trim()) parts.push(`User: ${text.trim()}`);
		} else if (msg.role === "assistant") {
			const textParts: string[] = [];
			const toolUses: string[] = [];
			for (const c of msg.content) {
				if (c.type === "text") {
					const t = textOf(c);
					if (t.trim()) textParts.push(t);
				} else if (c.type === "toolCall") {
					toolUses.push(c.name);
				}
			}
			const text = textParts.join("\n").trim();
			const summary: string[] = [];
			if (text) summary.push(text);
			if (toolUses.length > 0) summary.push(`[called ${toolUses.join(", ")}]`);
			if (summary.length > 0) parts.push(`Assistant: ${summary.join("\n")}`);
		} else if (msg.role === "toolResult") {
			let text = getToolResultText(msg);
			if (text.length > MAX_TOOL_RESULT_CHARS) {
				text = text.slice(0, MAX_TOOL_RESULT_CHARS) + `\n... [truncated ${text.length - MAX_TOOL_RESULT_CHARS} chars]`;
			}
			parts.push(`Tool(${msg.toolName}) → ${text}`);
		}
	}

	if (parts.length === 0) return null;

	let joined = parts.join("\n\n");
	if (joined.length > MAX_TRANSCRIPT_CHARS) {
		joined = joined.slice(joined.length - MAX_TRANSCRIPT_CHARS) + "\n... [older transcript trimmed]";
	}
	return joined;
}

/**
 * Build the stream-json user-message envelope from Pi's Context.
 *
 * @param context            Pi's `Context` (system prompt + messages + tools).
 * @param options.sessionId  Current Pi session id (used to short-circuit when
 *                           nothing new arrived).
 * @param options.reasoning  Optional reasoning level → injected keyword.
 * @param options.includeHistoryContext  If true, render a transcript preamble
 *                           from prior messages. We do this whenever the
 *                           conversation has more than just a single user
 *                           message (matches the opencode plugin's behavior).
 */
export function buildUserMessage(
	context: Context,
	options: {
		reasoning?: string;
		includeHistoryContext?: boolean;
	} = {},
): { type: "user"; message: { role: "user"; content: ContentBlock[] } } {
	const messages = context.messages;

	// Find the boundary: index of the most recent assistant message.
	// Everything AFTER it is the "new" content (user + tool results).
	// Everything BEFORE it is prior context.
	let lastAssistantIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "assistant") {
			lastAssistantIdx = i;
			break;
		}
	}
	const newMessages = messages.slice(lastAssistantIdx + 1);
	const priorMessages = messages.slice(0, lastAssistantIdx + 1);

	const blocks: ContentBlock[] = [];

	// When the CLI is being asked to "continue" a conversation it
	// doesn't natively remember (e.g. a new turn after we've torn down
	// the long-lived process), replay the prior messages as a flat
	// transcript so the model can see the context.
	if (options.includeHistoryContext && priorMessages.length > 0) {
		const transcript = renderTranscript(priorMessages);
		if (transcript) {
			blocks.push({
				type: "text",
				text:
					"<conversation_history>\nThe following is the prior conversation:\n\n" +
					transcript +
					"\n</conversation_history>\n\nNow continuing with:\n\n",
			});
		}
	}

	// Pack the "new" content: user text/images + tool results. When the
	// new content consists only of tool results, append a short text
	// block — the Claude CLI rejects a user message whose content is
	// exclusively tool_result blocks (or at least behaves inconsistently).
	const blocksBeforeResults = blocks.length;
	let addedToolResult = false;
	for (const msg of newMessages) {
		if (msg.role === "toolResult") {
			addedToolResult = true;
		}
		blocks.push(...messageToBlocks(msg));
	}
	if (addedToolResult && blocksBeforeResults === 0) {
		blocks.push({ type: "text", text: "(Tool results above — please continue.)" });
	}

	// Fall back to a non-empty sentinel if we have no content at all.
	// The Claude CLI rejects zero-block user messages.
	if (blocks.length === 0) {
		blocks.push({ type: "text", text: "(empty)" });
	}

	// Inject the reasoning keyword into the last text block, mirroring the
	// opencode plugin's behavior — Claude Code reads these parenthetical
	// tokens as out-of-band reasoning hints.
	if (options.reasoning) {
		const keyword = REASONING_KEYWORDS[options.reasoning];
		if (keyword) {
			for (let i = blocks.length - 1; i >= 0; i--) {
				if (blocks[i].type === "text") {
					const tb = blocks[i] as TextBlock;
					tb.text = tb.text ? `${tb.text}\n\n(${keyword})` : `(${keyword})`;
					break;
				}
			}
		}
	}

	return {
		type: "user",
		message: { role: "user", content: blocks },
	};
}

/**
 * Serialize the user message as a single JSONL line for the CLI's stdin.
 */
export function serializeUserMessage(
	context: Context,
	options: { reasoning?: string; includeHistoryContext?: boolean } = {},
): string {
	return JSON.stringify(buildUserMessage(context, options));
}

/**
 * Build a list of `tool` definitions for the Claude CLI from Pi's
 * `Tool[]`. Each Pi tool is converted to the Anthropic tool schema that
 * Claude Code expects.
 */
export function toolsForClaude(tools: Tool[] | undefined): unknown[] {
	if (!tools || tools.length === 0) return [];
	return tools.map((t) => ({
		name: t.name,
		description: t.description,
		input_schema: t.parameters as unknown as Record<string, unknown>,
	}));
}

/**
 * Build a system prompt to be passed via --append-system-prompt-file or
 * --system-prompt (we use the former to keep the model close to Claude
 * Code's default system prompt). The CLI already prepends its own
 * Claude Code system prompt; this appends Pi's.
 */
export function appendSystemPrompt(context: Context): string {
	return context.systemPrompt ?? "";
}
