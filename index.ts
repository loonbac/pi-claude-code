/**
 * pi-claude-code — Claude Code CLI provider for Pi Code Agent.
 *
 * Port of `@khalilgharbaoui/opencode-claude-code-plugin` (the upstream
 * opencode plugin by Khalil Gharbaoui). Registers a `claude-code`
 * provider that spawns the local `claude` CLI and pipes stream-json
 * events back into Pi's `AssistantMessageEventStream`.
 *
 * Usage:
 *   pi -e ./index.ts            # load directly
 *   pi install /path/to/this    # install as a package
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { createStreamClaudeCode } from "./src/stream.js";
import { MODELS, PROVIDER_ID, PROVIDER_NAME, THINKING_LEVEL_MAP } from "./src/models.js";
import { _resetSessionState } from "./src/session-manager.js";

const DEFAULT_CLI_PATH = process.env.CLAUDE_CLI_PATH ?? "claude";

interface ProviderSettings {
	cliPath?: string;
	cwd?: string;
	skipPermissions?: boolean;
	permissionMode?: string;
	thinking?: boolean;
	thinkingDisplay?: "summarized" | "omitted" | "none";
	disallowedTools?: string[];
	compactionModel?: string;
	debug?: boolean;
}

/**
 * Read the optional `provider.claude-code.options` block from Pi's
 * settings.json. Pi stores provider config under a top-level
 * `provider` key (per the custom-provider docs).
 */
function loadProviderSettings(): ProviderSettings {
	try {
		const configDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
		const settingsPath = join(configDir, "settings.json");
		if (!existsSync(settingsPath)) return {};
		const raw = readFileSync(settingsPath, "utf8");
		const json = JSON.parse(raw) as { provider?: Record<string, { options?: ProviderSettings }> };
		return json.provider?.[PROVIDER_ID]?.options ?? {};
	} catch (err) {
		if (process.env.PI_CLAUDE_CODE_DEBUG) {
			console.error("[pi-claude-code] failed to read settings.json", err);
		}
		return {};
	}
}

function resolveCwd(configured: string | undefined): string {
	if (configured) return configured;
	const live = process.cwd();
	// Reject useless values like "/" (common on macOS GUI launches).
	if (typeof live === "string" && live.length > 1 && live !== "/") return live;
	return live;
}

function resolveThinkingLevel(opts: ProviderSettings, envVar?: string | null): string | undefined {
	// Pi sets the reasoning level per-call via `options.reasoning`. We
	// don't need to map it here — the stream function reads it from
	// the SimpleStreamOptions. This helper exists so the entry point
	// can log a one-time notice about reasoning defaults.
	if (envVar) return envVar;
	return undefined;
}

export default function (pi: ExtensionAPI) {
	let settings: ProviderSettings;
	try {
		settings = loadProviderSettings();
	} catch (err) {
		console.error("[pi-claude-code] failed to load settings:", err);
		settings = {};
	}
	const cliPath = settings.cliPath ?? DEFAULT_CLI_PATH;
	const skipPermissions = settings.skipPermissions ?? true;
	const thinkingDisplay = settings.thinkingDisplay ?? "summarized";
	const debug = settings.debug ?? false;
	const cwd = resolveCwd(settings.cwd);
	const compactionModel = settings.compactionModel ?? "claude-haiku-4-5";

	const stream = createStreamClaudeCode({
		cliPath,
		cwd,
		skipPermissions,
		permissionMode: settings.permissionMode,
		thinkingDisplay,
		disallowedTools: settings.disallowedTools,
		debug,
		compactionModel,
	});

	try {
		pi.registerProvider(PROVIDER_ID, {
			name: PROVIDER_NAME,
			baseUrl: "https://claude-code.local", // unused — streamSimple handles transport
			apiKey: "unused", // required field; streamSimple doesn't use it
			api: PROVIDER_ID,
			streamSimple: stream,
			models: MODELS.map((m) => ({
				id: m.id,
				name: m.name,
				reasoning: m.reasoning,
				input: m.input,
				cost: m.cost,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				thinkingLevelMap: m.reasoning
					? {
							off: null,
							minimal: null,
							low: THINKING_LEVEL_MAP.low,
							medium: THINKING_LEVEL_MAP.medium,
							high: THINKING_LEVEL_MAP.high,
							xhigh: THINKING_LEVEL_MAP.xhigh,
							max: THINKING_LEVEL_MAP.max,
						}
					: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
			})),
		});
	} catch (err) {
		console.error("[pi-claude-code] registerProvider failed:", err);
		if (err instanceof Error) console.error(err.stack);
	}

	if (debug) {
		pi.on("session_start", async (_event, ctx) => {
			ctx.ui.notify(`pi-claude-code loaded (cli=${cliPath}, cwd=${cwd})`, "info");
		});
	}

	// Clean up all long-lived Claude CLI processes when the Pi session
	// ends (quit, reload, /new, /resume, /fork, /clone). Without this
	// the child processes would linger after pi exits.
	pi.on("session_shutdown", async () => {
		_resetSessionState();
	});
}
