/**
 * Model definitions for the Claude Code provider.
 *
 * Per-token costs derived from Anthropic per-million-token pricing.
 * IDs match what `claude --model` accepts, so they can be passed straight
 * through to the Claude Code CLI.
 */

export const PROVIDER_ID = "claude-code";
export const PROVIDER_NAME = "Claude Code (CLI)";

const haikuCost = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
const sonnetCost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const opusCost = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
const fableCost = { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 };

/**
 * Reasoning effort variant → `(keyword)` injected into the user message
 * to nudge Claude into a particular thinking depth. This is how the
 * Claude Code CLI exposes its reasoning control; see the original
 * opencode plugin's `message-builder.ts` for the equivalent table.
 */
export const REASONING_KEYWORDS: Record<string, string | null> = {
	minimal: null,
	low: "think",
	medium: "think hard",
	high: "think harder",
	xhigh: "megathink",
	max: "ultrathink",
};

export interface ModelDefinition {
	id: string;
	name: string;
	family: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	releaseDate: string;
}

export const MODELS: ModelDefinition[] = [
	{
		id: "claude-haiku-4-5",
		name: "Claude Haiku 4.5",
		family: "haiku",
		reasoning: false,
		input: ["text", "image"],
		contextWindow: 200_000,
		maxTokens: 8_192,
		cost: haikuCost,
		releaseDate: "2025-10-22",
	},
	{
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		family: "sonnet",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 16_384,
		cost: sonnetCost,
		releaseDate: "2025-04-14",
	},
	{
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		family: "sonnet",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 16_384,
		cost: sonnetCost,
		releaseDate: "2025-06-19",
	},
	{
		id: "claude-opus-4-5",
		name: "Claude Opus 4.5",
		family: "opus",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 16_384,
		cost: opusCost,
		releaseDate: "2025-04-14",
	},
	{
		id: "claude-opus-4-6",
		name: "Claude Opus 4.6",
		family: "opus",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 16_384,
		cost: opusCost,
		releaseDate: "2025-06-19",
	},
	{
		id: "claude-opus-4-7",
		name: "Claude Opus 4.7",
		family: "opus",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 16_384,
		cost: opusCost,
		releaseDate: "2025-07-16",
	},
	{
		id: "claude-opus-4-8",
		name: "Claude Opus 4.8",
		family: "opus",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 16_384,
		cost: opusCost,
		releaseDate: "2026-05-28",
	},
	{
		id: "claude-fable-5",
		name: "Claude Fable 5",
		family: "fable",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		cost: fableCost,
		releaseDate: "2026-06-09",
	},
];

/**
 * Thinking level → Claude Code's reasoning keyword. Mirrors the
 * `REASONING_KEYWORDS` table for the variants exposed in the UI
 * (`low` / `medium` / `high` / `xhigh` / `max`).
 */
export const THINKING_LEVEL_MAP: Record<string, string> = {
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};
