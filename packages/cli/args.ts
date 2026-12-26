/**
 * CLI argument parsing and help display
 */

import { existsSync } from "node:fs";
import type { ThinkingLevel } from "../../src/core/agent/types.js";
import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../../src/config.js";
import type { ExtensionFlag } from "../../src/core/extensions/types.js";

export type Mode =
	| "text"
	| "json"
	| "rpc"
	| "gui"
	| "gateway"
	| "fs-rpc"
	| "desktop-worker"
	| "provider-provision-rpc"
	| "doctor";

export interface Args {
	provider?: string;
	model?: string;
	apiKey?: string;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	thinking?: ThinkingLevel;
	rewind?: string | true;
	help?: boolean;
	version?: boolean;
	mode?: Mode;
	noSession?: boolean;
	sessionDir?: string;
	models?: string[];
	tools?: string[];
	noTools?: boolean;
	extensions?: string[];
	noExtensions?: boolean;
	/** Disable built-in extensions (e.g. agent-browser). */
	noBuiltinExtensions?: boolean;
	/** Disable built-in skills (ignores settings.enabledBuiltinSkills / disabledBuiltinSkills). */
	noBuiltinSkills?: boolean;
	print?: boolean;
	/** doctor mode: remove cleanable findings instead of just reporting. */
	clean?: boolean;
	export?: string;
	noSkills?: boolean;
	skills?: string[];
	promptTemplates?: string[];
	noPromptTemplates?: boolean;
	themes?: string[];
	noThemes?: boolean;
	noContextFiles?: boolean;
	listModels?: string | true;
	offline?: boolean;
	verbose?: boolean;
	continue?: boolean;
	/** Start the persistent ("main") agent. */
	main?: boolean;
	/** Override the main agent working directory. */
	mainDir?: string;
	/** Override the main agent memory directory. */
	memoryDir?: string;
	messages: string[];
	fileArgs: string[];
	/** Unknown flags (potentially extension flags) - map of flag name to value */
	unknownFlags: Map<string, boolean | string>;
	diagnostics: Array<{ type: "warning" | "error"; message: string }>;
}

const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function isValidThinkingLevel(level: string): level is ThinkingLevel {
	return VALID_THINKING_LEVELS.includes(level as ThinkingLevel);
}

export function parseArgs(args: string[]): Args {
	const result: Args = {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		diagnostics: [],
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (i === 0 && arg === "gui") {
			result.mode = "gui";
		} else if (arg === "--help" || arg === "-h") {
			result.help = true;
		} else if (arg === "--version" || arg === "-v") {
			result.version = true;
		} else if (arg === "--mode" && i + 1 < args.length) {
			const mode = args[++i];
			if (
				mode === "text" ||
				mode === "json" ||
				mode === "rpc" ||
				mode === "gui" ||
				mode === "gateway" ||
				mode === "fs-rpc" ||
				mode === "desktop-worker" ||
				mode === "provider-provision-rpc" ||
				mode === "doctor"
			) {
				result.mode = mode;
			}
		} else if (arg === "--rewind") {
			// --rewind [id]: alone = auto-resume latest, with id = jump to branch
			if (i + 1 < args.length && !args[i + 1].startsWith("-") && !args[i + 1].startsWith("@")) {
				result.rewind = args[++i];
			} else {
				result.rewind = true;
			}
		} else if (arg === "--provider" && i + 1 < args.length) {
			result.provider = args[++i];
		} else if (arg === "--model" && i + 1 < args.length) {
			result.model = args[++i];
		} else if (arg === "--api-key" && i + 1 < args.length) {
			result.apiKey = args[++i];
		} else if (arg === "--system-prompt" && i + 1 < args.length) {
			result.systemPrompt = args[++i];
		} else if (arg === "--append-system-prompt" && i + 1 < args.length) {
			result.appendSystemPrompt = result.appendSystemPrompt ?? [];
			result.appendSystemPrompt.push(args[++i]);
		} else if (arg === "--no-session") {
			result.noSession = true;
		} else if (arg === "--clean") {
			result.clean = true;
		} else if (arg === "--session-dir" && i + 1 < args.length) {
			result.sessionDir = args[++i];
		} else if (arg === "--models" && i + 1 < args.length) {
			result.models = args[++i].split(",").map((s) => s.trim());
		} else if (arg === "--no-tools") {
			result.noTools = true;
		} else if (arg === "--tools" && i + 1 < args.length) {
			result.tools = args[++i]
				.split(",")
				.map((s) => s.trim())
				.filter((name) => name.length > 0);
		} else if (arg === "--thinking" && i + 1 < args.length) {
			const level = args[++i];
			if (isValidThinkingLevel(level)) {
				result.thinking = level;
			} else {
				result.diagnostics.push({
					type: "warning",
					message: `Invalid thinking level "${level}". Valid values: ${VALID_THINKING_LEVELS.join(", ")}`,
				});
			}
		} else if (arg === "--print" || arg === "-p") {
			result.print = true;
		} else if (arg === "--export" && i + 1 < args.length) {
			result.export = args[++i];
		} else if ((arg === "--extension" || arg === "-e") && i + 1 < args.length) {
			result.extensions = result.extensions ?? [];
			result.extensions.push(args[++i]);
		} else if (arg === "--no-extensions" || arg === "-ne") {
			result.noExtensions = true;
		} else if (arg === "--no-builtin-extensions") {
			result.noBuiltinExtensions = true;
		} else if (arg === "--no-builtin-skills") {
			result.noBuiltinSkills = true;
		} else if (arg === "--skill" && i + 1 < args.length) {
			result.skills = result.skills ?? [];
			result.skills.push(args[++i]);
		} else if (arg === "--prompt-template" && i + 1 < args.length) {
			result.promptTemplates = result.promptTemplates ?? [];
			result.promptTemplates.push(args[++i]);
		} else if (arg === "--theme" && i + 1 < args.length) {
			result.themes = result.themes ?? [];
			result.themes.push(args[++i]);
		} else if (arg === "--no-skills" || arg === "-ns") {
			result.noSkills = true;
		} else if (arg === "--no-prompt-templates" || arg === "-np") {
			result.noPromptTemplates = true;
		} else if (arg === "--no-themes") {
			result.noThemes = true;
		} else if (arg === "--no-context-files" || arg === "-nc") {
			result.noContextFiles = true;
		} else if (arg === "--list-models") {
			// Check if next arg is a search pattern (not a flag or file arg)
			if (i + 1 < args.length && !args[i + 1].startsWith("-") && !args[i + 1].startsWith("@")) {
				result.listModels = args[++i];
			} else {
				result.listModels = true;
			}
		} else if (arg === "--verbose") {
			result.verbose = true;
		} else if (arg === "--offline") {
			result.offline = true;
		} else if (arg === "--continue") {
			result.continue = true;
		} else if (arg === "--main") {
			result.main = true;
		} else if (arg === "--main-dir" && i + 1 < args.length) {
			result.mainDir = args[++i];
		} else if (arg === "--memory-dir" && i + 1 < args.length) {
			result.memoryDir = args[++i];
		} else if (arg.startsWith("@")) {
			// `-p "@file.txt do something"` arrives as ONE argv because of the
			// shell quotes — the naive slice would treat the trailing message as
			// part of the file name. When the whole token does not name an
			// existing file, split at the first whitespace and retry the head:
			// if that exists the tail is message text. Filenames containing
			// spaces keep working whenever the full token resolves to a file.
			const raw = arg.slice(1); // Remove @ prefix
			if (/\s/.test(raw) && !existsSync(raw)) {
				const splitAt = raw.search(/\s/);
				const head = raw.slice(0, splitAt);
				const tail = raw.slice(splitAt).trim();
				if (existsSync(head)) {
					result.fileArgs.push(head);
					if (tail) result.messages.push(tail);
					continue;
				}
			}
			result.fileArgs.push(raw);
		} else if (arg.startsWith("--")) {
			const eqIndex = arg.indexOf("=");
			if (eqIndex !== -1) {
				result.unknownFlags.set(arg.slice(2, eqIndex), arg.slice(eqIndex + 1));
			} else {
				const flagName = arg.slice(2);
				const next = args[i + 1];
				if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) {
					result.unknownFlags.set(flagName, next);
					i++;
				} else {
					result.unknownFlags.set(flagName, true);
				}
			}
		} else if (arg.startsWith("-") && !arg.startsWith("--")) {
			result.diagnostics.push({ type: "error", message: `Unknown option: ${arg}` });
		} else if (!arg.startsWith("-")) {
			result.messages.push(arg);
		}
	}

	return result;
}

export function printHelp(extensionFlags?: ExtensionFlag[]): void {
	const extensionFlagsText =
		extensionFlags && extensionFlags.length > 0
			? `\n${chalk.bold("Extension CLI Flags:")}\n${extensionFlags
					.map((flag) => {
						const value = flag.type === "string" ? " <value>" : "";
						const description = flag.description ?? `Registered by ${flag.extensionPath}`;
						return `  --${flag.name}${value}`.padEnd(30) + description;
					})
					.join("\n")}\n`
			: "";
	console.log(`${chalk.bold(APP_NAME)} - AI coding assistant with cli tool and built-in commands

${chalk.bold("Usage:")}
  ${APP_NAME} [options] [@files...] [messages...]

${chalk.bold("Built-in Commands (handled internally by the cli tool):")}
  builtin _read <path> [--offset N] [--limit N]  # Read file with 4-hex line anchors
  builtin _write <path> <content>                # Write file
  builtin _edit <path> <op> <range> [new]        # Edit anchored whole line(s)

All other commands (grep, find, ls, git, npm, etc.) are passed to the system shell as-is.
If grep/find/ls are missing from PATH, Pizza injects temporary shims only for those missing commands.

${chalk.bold("Commands:")}
  ${APP_NAME} gui                      Open the local GUI workbench
  ${APP_NAME} gateway status           Show gateway daemon status and agent pool
  ${APP_NAME} gateway start            Start the gateway daemon
  ${APP_NAME} gateway stop             Stop the gateway daemon
  ${APP_NAME} gateway restart          Restart the gateway daemon
  ${APP_NAME} plugin install <src> [-l]  Install extension source and add to settings
  ${APP_NAME} plugin remove <src> [-l]   Remove extension source from settings
  ${APP_NAME} plugin uninstall <src> [-l] Alias for remove
  ${APP_NAME} plugin update [source]     Update installed extensions (skips pinned sources)
  ${APP_NAME} plugin list                List installed extensions from settings
  ${APP_NAME} mcp add|remove|list|login|logout  Manage MCP servers (see ${APP_NAME} mcp --help)
  ${APP_NAME} config                    Open TUI to enable/disable package resources
  ${APP_NAME} sessions [--all] [--json] List saved sessions (see ${APP_NAME} sessions --help)
  ${APP_NAME} update [check]            Check npm registry / GitHub releases for a newer version
  ${APP_NAME} update enable|disable     Turn the automatic startup update check on or off
  ${APP_NAME} plugin --help             Show help for plugin commands

${chalk.bold("Options:")}
  --provider <name>              Provider name (default: google)
  --model <pattern>              Model pattern or ID (supports "provider/id" and optional ":<thinking>")
  --api-key <key>                API key (defaults to env vars)
  --system-prompt <text>         System prompt (default: coding assistant prompt)
  --append-system-prompt <text>  Append text or file contents to the system prompt (can be used multiple times)
  --mode <mode>                  Output mode: text (default), json, rpc, gui, or gateway
  --print, -p                    Non-interactive mode: process prompt and exit
  --rewind [id]                  Resume eternal conversation (default), or jump to a branch by id
  --session-dir <dir>            Directory for session storage and lookup
  --no-session                   Don't save session (ephemeral)
  --models <patterns>            Comma-separated model patterns for Ctrl+P cycling
                                 Supports globs (anthropic/*, *sonnet*) and fuzzy matching
  --no-tools                     Start with no commands and no shell (the cli tool is omitted unless --tools adds entries back)
  --tools <tools>                Comma-separated list of cli command names ("_read", "_write", ...)
                                 and "shell" to enable the shell fallback
  --thinking <level>             Set thinking level: off, minimal, low, medium, high, xhigh
  --extension, -e <path>         Load an extension file (can be used multiple times)
  --no-extensions, -ne           Disable extension discovery (explicit -e paths still work)
  --no-builtin-extensions        Disable built-in extensions (e.g. agent-browser)
  --skill <path>                 Load a skill file or directory (can be used multiple times)
  --no-builtin-skills            Disable built-in skills (enabled ones from settings too)
  --no-skills, -ns               Disable skills discovery and loading
  --prompt-template <path>       Load a prompt template file or directory (can be used multiple times)
  --no-prompt-templates, -np     Disable prompt template discovery and loading
  --theme <path>                 Load a theme file or directory (can be used multiple times)
  --no-themes                    Disable theme discovery and loading
  --no-context-files, -nc        Disable AGENTS.md and CLAUDE.md discovery and loading
  --export <file>                Export session file to HTML and exit
  --list-models [search]         List available models (with optional fuzzy search)
  --verbose                      Force verbose startup (overrides quietStartup setting)
  --offline                      Disable startup network operations (same as PIZZA_OFFLINE=1)
  --continue                     Continue previous session (default if not --no-session)
  --main                         Start the persistent ("main") agent with soul + long-term memory
  --main-dir <path>              Override the main agent working directory (default: ~/.pizza/main)
  --memory-dir <path>            Override the main agent memory directory (default: <main-dir>/memory)
  --help, -h                     Show this help
  --version, -v                  Show version number

Extensions can register additional flags (e.g., --plan from plan-mode extension).${extensionFlagsText}

${chalk.bold("Examples:")}
  # Interactive mode
  ${APP_NAME}

  # Local GUI
  ${APP_NAME} gui

  # Interactive mode with initial prompt
  ${APP_NAME} "List all .ts files in src/"

  # Include files in initial message
  ${APP_NAME} @prompt.md @image.png "What color is the sky?"

  # Non-interactive mode (process and exit)
  ${APP_NAME} -p "List all .ts files in src/"

  # Multiple messages (interactive)
  ${APP_NAME} "Read package.json" "What dependencies do we have?"

  # Continue previous session
  ${APP_NAME} --continue "What did we discuss?"

  # Use different model
  ${APP_NAME} --provider openai --model gpt-4o-mini "Help me refactor this code"

  # Use model with provider prefix (no --provider needed)
  ${APP_NAME} --model openai/gpt-4o "Help me refactor this code"

  # Use model with thinking level shorthand
  ${APP_NAME} --model sonnet:high "Solve this complex problem"

  # Limit model cycling to specific models
  ${APP_NAME} --models claude-sonnet,claude-haiku,gpt-4o

  # Limit to a specific provider with glob pattern
  ${APP_NAME} --models "github-copilot/*"

  # Cycle models with fixed thinking levels
  ${APP_NAME} --models sonnet:high,haiku:low

  # Start with a specific thinking level
  ${APP_NAME} --thinking high "Solve this complex problem"

  # Read-only mode (no file modifications possible)
  ${APP_NAME} --tools _read,shell -p "Review the code in src/"

  # Persistent ("main") agent with soul + long-term memory
  ${APP_NAME} --main
  ${APP_NAME} --main --main-dir ~/my-main --memory-dir ~/my-main/mem

  # Export an event session to HTML
  ${APP_NAME} --export event-session:<workspace-id>:<session-id>
  ${APP_NAME} --export <session-id> output.html

  # List saved sessions for this workspace
  ${APP_NAME} sessions

  # List every workspace as machine-readable JSON
  ${APP_NAME} sessions --all --json

${chalk.bold("Environment Variables:")}
  ANTHROPIC_API_KEY                - Anthropic Claude API key
  ANTHROPIC_OAUTH_TOKEN            - Anthropic OAuth token (alternative to API key)
  OPENAI_API_KEY                   - OpenAI GPT API key
  AZURE_OPENAI_API_KEY             - Azure OpenAI API key
  AZURE_OPENAI_BASE_URL            - Azure OpenAI base URL (https://{resource}.openai.azure.com/openai/v1)
  AZURE_OPENAI_RESOURCE_NAME       - Azure OpenAI resource name (alternative to base URL)
  AZURE_OPENAI_API_VERSION         - Azure OpenAI API version (default: v1)
  AZURE_OPENAI_DEPLOYMENT_NAME_MAP - Azure OpenAI model=deployment map (comma-separated)
  GEMINI_API_KEY                   - Google Gemini API key
  GROQ_API_KEY                     - Groq API key
  CEREBRAS_API_KEY                 - Cerebras API key
  XAI_API_KEY                      - xAI Grok API key
  FIREWORKS_API_KEY                - Fireworks API key
  OPENROUTER_API_KEY               - OpenRouter API key
  AI_GATEWAY_API_KEY               - Vercel AI Gateway API key
  ZAI_API_KEY                      - ZAI API key
  MISTRAL_API_KEY                  - Mistral API key
  MINIMAX_API_KEY                  - MiniMax API key
  OPENCODE_API_KEY                 - OpenCode Zen/OpenCode Go API key
  KIMI_API_KEY                     - Kimi For Coding API key
  AWS_PROFILE                      - AWS profile for Amazon Bedrock
  AWS_ACCESS_KEY_ID                - AWS access key for Amazon Bedrock
  AWS_SECRET_ACCESS_KEY            - AWS secret key for Amazon Bedrock
  AWS_BEARER_TOKEN_BEDROCK         - Bedrock API key (bearer token)
  AWS_REGION                       - AWS region for Amazon Bedrock (e.g., us-east-1)
  ${ENV_AGENT_DIR.padEnd(32)} - Session storage directory (default: ~/${CONFIG_DIR_NAME}/agent)
  PIZZA_PACKAGE_DIR                - Override package directory (for Nix/Guix store paths)
  PIZZA_OFFLINE                    - Disable startup network operations when set to 1/true/yes
  PIZZA_TELEMETRY                  - Override install telemetry when set to 1/true/yes or 0/false/no
  PIZZA_SHARE_VIEWER_URL           - Base URL for /share command (default: https://pizza.dev/session/)
  PIZZA_AI_ANTIGRAVITY_VERSION     - Override Antigravity User-Agent version (e.g., 1.23.0)

${chalk.bold("Built-in Tool Names:")}
  read   - Read file contents
  cli    - Execute CLI commands
  edit   - Edit files with find/replace
  write  - Write files (creates/overwrites)
  grep   - Search file contents (read-only, off by default)
  find   - Find files by glob pattern (read-only, off by default)
  ls     - List directory contents (read-only, off by default)
`);
}
