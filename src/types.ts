/**
 * Shared types for the INCEPTION harness.
 *
 * Terminology:
 *  - TO: the layer 0 agent ("The Orchestrator"). The user talks to TO.
 *  - layer N agent: a child of a layer N-1 agent. Never called a "subagent".
 *  - session: one independent conversation tree rooted at a TO agent.
 */

// ---------------------------------------------------------------------------
// Agents & sessions
// ---------------------------------------------------------------------------

export type AgentStatus = "idle" | "running" | "queued" | "error" | "cancelled";

export interface AgentDef {
	id: string;
	sessionId: string;
	name: string;
	layer: number;
	parentId: string | null;
	cwd: string;
	task: string;
	context: string | null;
	status: AgentStatus;
	createdAt: number;
	updatedAt: number;
	completedAt: number | null;
	result: string | null;
	error: string | null;
	/** Number of times this agent has been woken / run. */
	runs: number;
	/** Number of LLM turns spent in total. */
	turns: number;
}

export interface SessionDef {
	id: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	rootAgentId: string;
}

export interface SlotsInfo {
	/** Concurrently running agents across all sessions (including TO agents). */
	running: number;
	/** Global maximum concurrently running agents. */
	max: number;
	/** Agents waiting for a free slot. */
	queued: number;
	/** Total registered agents across all sessions. */
	totalAgents: number;
	/** Total sessions known to the runtime. */
	sessions: number;
}

export interface AgentSnapshot extends AgentDef {
	inboxCount: number;
}

export interface SessionSnapshot {
	session: SessionDef;
	agents: AgentSnapshot[];
	logs: Record<string, LogEntry[]>;
	wire: WireMessage[];
	maxAgents: number;
	slots: SlotsInfo;
}

export interface SessionSummary {
	session: SessionDef;
	agentCount: number;
	running: number;
	queued: number;
}

// ---------------------------------------------------------------------------
// LLM chat types (OpenAI-compatible)
// ---------------------------------------------------------------------------

export interface ToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

/** OpenAI multimodal content part: literal text. */
export interface TextContentPart {
	type: "text";
	text: string;
}

/** OpenAI multimodal content part: an image referenced by URL (https) or data URL. */
export interface ImageContentPart {
	type: "image_url";
	image_url: { url: string; detail?: "auto" | "low" | "high" };
}

/** One part of a multimodal message body. */
export type LlmContentPart = TextContentPart | ImageContentPart;

/** Model-facing message content: plain text, or an array of multimodal parts. */
export type LlmContent = string | LlmContentPart[] | null;

export type LlmMessage =
	| { role: "user"; content: string | LlmContentPart[] }
	| { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
	| { role: "tool"; tool_call_id: string; name?: string; content: string };

export interface ChatToolDef {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, any>;
	};
}

export interface ChatUsage {
	promptTokens?: number;
	completionTokens?: number;
	totalTokens?: number;
}

export interface ChatResult {
	content: string;
	reasoning: string;
	toolCalls: ToolCall[];
	finishReason: string;
	usage?: ChatUsage;
}

export interface ChatOptions {
	baseUrl: string;
	apiKey: string;
	model: string;
	messages: Array<LlmMessage | { role: "system"; content: string }>;
	tools: ChatToolDef[];
	signal?: AbortSignal;
	maxTokens?: number;
	temperature?: number;
	/** Extra HTTP headers (e.g. OpenRouter's HTTP-Referer/X-Title). */
	headers?: Record<string, string>;
	onContent?: (delta: string) => void;
	onReasoning?: (delta: string) => void;
	onRetry?: (attempt: number, error: string) => void;
}

export type ChatFn = (opts: ChatOptions) => Promise<ChatResult>;

// ---------------------------------------------------------------------------
// Logs, inbox, wire traffic
// ---------------------------------------------------------------------------

export type LogType =
	| "user"
	| "assistant"
	| "tool_call"
	| "tool_result"
	| "info"
	| "error"
	| "message_in"
	| "message_out";

export interface LogEntry {
	id: string;
	ts: number;
	type: LogType;
	text: string;
	/** Tool name, or sender/recipient name for message entries. */
	name?: string;
	/** Raw arguments summary for tool_call entries. */
	args?: string;
	ok?: boolean;
	from?: string;
	to?: string;
	/** Local image file paths attached to a user message. */
	images?: string[];
}

export type MessageKind = "message" | "result" | "escalation" | "system";

export interface InboxMessage {
	id: string;
	ts: number;
	fromId: string;
	fromName: string;
	fromLayer: number;
	toId: string;
	kind: MessageKind;
	content: string;
}

export interface WireMessage {
	id: string;
	ts: number;
	fromId: string;
	fromName: string;
	fromLayer: number;
	toId: string;
	toName: string;
	toLayer: number;
	kind: MessageKind;
	preview: string;
	/** Sessions that should receive this wire message (sender and recipient sessions). */
	sessionIds: string[];
}

// ---------------------------------------------------------------------------
// Config & provider
// ---------------------------------------------------------------------------

export interface CustomProviderConfig {
	/** OpenAI-compatible base URL (without trailing slash or /chat/completions). */
	baseUrl: string;
	/** Inline API key (stored in config.json, mode 0600). Prefer apiKeyEnv when possible. */
	apiKey?: string;
	/** Name of an environment variable that holds the API key. */
	apiKeyEnv?: string;
	/** Default model id for this provider. */
	model?: string;
	/** Cached/known model ids for this provider. */
	models?: string[];
	/** Extra HTTP headers sent with chat/model requests. */
	headers?: Record<string, string>;
	label?: string;
	createdAt?: number;
}

export interface InceptionConfig {
	maxAgents: number;
	/** Legacy direct route (still honored). */
	baseUrl?: string;
	apiKey?: string;
	/** Active model id (applies to the active provider). */
	model?: string;
	maxSteps?: number;
	maxTokens?: number;
	defaultCwd?: string;
	/** Active provider name (built-in preset id or custom provider key). */
	provider?: string;
	/** Custom providers and overrides of built-in presets. */
	providers?: Record<string, CustomProviderConfig>;
	/**
	 * Active TUI colour theme id (e.g. "midnight", "sunset"), as listed by
	 * `themeIds()` in ./theme. Absent / unknown means the default theme
	 * (`DEFAULT_THEME_ID`). Plain string key: this file does not import ./theme.
	 */
	theme?: string;
}

export interface ProviderConfig {
	baseUrl: string;
	apiKey: string;
	model: string;
	maxTokens?: number;
	source: string;
	provider?: string;
	headers?: Record<string, string>;
}

export interface ProviderInfo {
	name: string;
	kind: "builtin" | "custom";
	baseUrl: string;
	configured: boolean;
	/** How the API key is resolved: e.g. "env:OPENAI_API_KEY", "config", "none", "optional". */
	keySource: string;
	envKeys: string[];
	defaultModel?: string;
	models: string[];
	cachedModels?: string[];
	fetchedAt?: number;
	active: boolean;
	docs?: string;
	label?: string;
}

export interface ActiveProviderInfo {
	provider: string;
	model: string;
	baseUrl: string;
	source: string;
	keySource?: string;
}

export interface LibraryToolMeta {
	name: string;
	description: string;
	parameters: Record<string, any>;
	interpreter: "bash" | "python" | "node" | "powershell";
	scriptPath: string;
	createdAt: number;
	createdBy: string;
}

export interface LibraryTool {
	meta: LibraryToolMeta;
	code: string;
}

export interface SkillMeta {
	name: string;
	slug: string;
	description: string;
	dir: string;
	file: string;
	createdAt: number;
}

// ---------------------------------------------------------------------------
// Runtime events (also pushed over RPC to clients)
// ---------------------------------------------------------------------------

export type RuntimeEvent =
	| { event: "agent.update"; sessionId: string; data: { agent: AgentSnapshot } }
	| { event: "agent.log"; sessionId: string; data: { agentId: string; entry: LogEntry } }
	| {
			event: "agent.delta";
			sessionId: string;
			data: { agentId: string; kind: "content" | "reasoning"; text: string };
	  }
	| { event: "agent.delta_end"; sessionId: string; data: { agentId: string } }
	| { event: "message"; sessionId: string; data: { message: WireMessage } }
	| { event: "slots"; sessionId?: string; data: SlotsInfo }
	| { event: "maxagents"; sessionId?: string; data: { max: number } }
	| { event: "session.update"; sessionId: string; data: { session: SessionDef } }
	| { event: "notice"; sessionId?: string; data: { level: "info" | "error"; text: string } };

// ---------------------------------------------------------------------------
// Client / TUI state
// ---------------------------------------------------------------------------

export interface LinkState {
	/** Stable pair key: sorted ids joined by "|". */
	key: string;
	aId: string;
	bId: string;
	aName: string;
	bName: string;
	aLayer: number;
	bLayer: number;
	/** Which side sent the most recent message. */
	lastFrom: "a" | "b";
	lastTs: number;
	count: number;
	preview: string;
}

export interface PendingStream {
	content: string;
	reasoning: string;
}

export interface SlashCommandSuggestion {
	/** Command name without the leading slash (e.g. "maxagents"). */
	name: string;
	/** Usage string including the slash (e.g. "/maxagents [N]"). */
	usage: string;
	/** One-line description shown in the command palette. */
	description: string;
	/** True when the command accepts arguments (Tab completion appends a space). */
	takesArgs: boolean;
}

export interface CommandPaletteState {
	items: SlashCommandSuggestion[];
	selected: number;
}

/** One session tab in the client-side tab strip. */
export interface SessionTab {
	id: string;
	title: string;
}

/** The /sessions picker overlay: the session.list rows plus the selected row. */
export interface SessionPickerState {
	items: Array<{ id: string; title: string; label?: string }>;
	selected: number;
}

/** One selectable model in the OpenCode-style model picker dialog. */
export interface ModelPickerItem {
	/** Provider id used for switching (e.g. "openai", "anthropic", a custom name). */
	provider: string;
	/** Optional human-readable provider label. */
	label?: string;
	/** Model id (e.g. "gpt-4o"). */
	model: string;
	/** True for the currently active provider+model pair. */
	active?: boolean;
	/** Where the list came from: live / cache / static / default. */
	source?: string;
}

/** The /models picker overlay: the full catalog, the search query, and the selected visible row. */
export interface ModelPickerState {
	items: ModelPickerItem[];
	query: string;
	selected: number;
}

/** One selectable row in the /theme picker overlay. */
export interface ThemePickerItem {
	/** Theme id (e.g. "midnight"). */
	id: string;
	/** Display name. */
	name: string;
	/** One-line description. */
	description: string;
	/** True for the currently active theme. */
	active?: boolean;
}

/** The /theme picker overlay: every theme, and the selected visible row. */
export interface ThemePickerState {
	items: ThemePickerItem[];
	query: string;
	selected: number;
}

/** One compressed long paste: the visible token plus the full text it expands to on send. */
export interface PastedTextEntry {
	token: string;
	text: string;
	lines: number;
}

/** Active provider/model shown in the prompt bar (from model.get / providers.list). */
export interface ActiveModelInfo {
	provider: string;
	model: string;
	baseUrl?: string;
	source?: string;
}

export interface ClientState {
	session: SessionDef;
	agents: Record<string, AgentSnapshot>;
	logs: Record<string, LogEntry[]>;
	wire: WireMessage[];
	maxAgents: number;
	slots: SlotsInfo;
	/** Agent whose conversation is shown on the left (defaults to the TO agent id). */
	selectedAgentId: string;
	input: string;
	/**
	 * Caret position inside the prompt input: a CODEPOINT index (Array.from) into
	 * the CLEANED input string (render.ts `cleanInput`, i.e. tabs already expanded
	 * to two spaces). `undefined` means "at the end", which is what every fixture
	 * and every pre-caret caller gets for free.
	 */
	inputCursor?: number;
	/** Active/recent talking links keyed by pair key. */
	links: Record<string, LinkState>;
	/** Streaming assistant text per agent, not yet committed to logs. */
	pending: Record<string, PendingStream>;
	/** Lines scrolled up from the bottom of the transcript. */
	scrollOffset: number;
	/** Monotonic animation tick (updated by the TUI loop). */
	tick: number;
	banner: { level: "info" | "error"; text: string; ts: number } | null;
	connected: boolean;
	/** Slash-command autocomplete palette shown while typing `/…` (null when closed). */
	palette?: CommandPaletteState | null;
	/** True when reasoning ("thinking") and tool-call details are collapsed (Ctrl+T). */
	collapsed: boolean;
	/** True when the agent map is shown full-screen (Ctrl+A). */
	mapFullscreen?: boolean;
	mapHidden?: boolean;
	mapFocused?: boolean;
	mapZoom?: number;
	mapPanX?: number;
	mapPanY?: number;
	/** First log id of the tool run currently being inspected. */
	toolCursor?: string;
	expandedTools?: Set<string>;
	/** Image paths attached to the next prompt (see /image). */
	attachments?: string[];
	/** True when the daemon is older than this CLI (it survived an update because busy). */
	daemonOutdated?: boolean;
	/** Version string reported by the daemon's "ping" RPC, when known. */
	daemonVersion?: string;
	/** Client-side session tabs (tab strip rendered only when there are two or more). */
	tabs?: SessionTab[];
	/** Session picker overlay opened by /sessions (null when closed). */
	sessionPicker?: SessionPickerState | null;
	/** Model picker overlay opened by /models (null when closed). */
	modelPicker?: ModelPickerState | null;
	/**
	 * Active TUI colour theme id. Absent (or unknown) == DEFAULT_THEME_ID from
	 * ./theme — the caller resolves it with `getTheme(state.theme)`.
	 */
	theme?: string;
	/** Theme picker overlay opened by /theme (null when closed). */
	themePicker?: ThemePickerState | null;
	/** Active provider/model displayed in the prompt bar's bottom border. */
	modelInfo?: ActiveModelInfo | null;
	/**
	 * Long pasted text blocks: each visible `[Pasted text ~N lines]` token in
	 * `state.input` maps to its original text, expanded again on submit.
	 */
	pastedTexts?: PastedTextEntry[];
}
