// Provider-path regression tests. Runs under `bun test` because src/index.ts
// transitively imports Bun-only OMP runtime modules.
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { calculateContextTokens, DEFAULT_COMPACTION_SETTINGS, generateSummary, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import { isUsageBackedContextOverflow } from "@oh-my-pi/pi-ai/error";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ContextEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import type { ContextEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSecretsEnabled, type SecretsMode } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { AssistantMessage, Context, Model, ProviderSessionState } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { getSessionPath } from "cc-session-io";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";

type Gate = { promise: Promise<void>; open: () => void };
function gate(): Gate {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { promise, open: () => resolve() };
}

type QueryRequest = { prompt: string | AsyncIterable<SDKUserMessage>; options: Options };
type QueryPlan = (request: QueryRequest) => AsyncGenerator<{ type: string } & Record<string, unknown>>;
let queryPlan: QueryPlan | undefined;
let forkPlan: ((id: string, options: { dir?: string; upToMessageId?: string }) => Promise<{ sessionId: string }>) | undefined;
let sdkHasUsage = false;
const requests: QueryRequest[] = [];

const releaseParent = gate();

// Parent query: streams "Hel", waits, then streams "lo" and finishes.
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
	createSdkMcpServer: (definition: unknown) => ({ instance: definition }),
	forkSession: (id: string, options: { dir?: string; upToMessageId?: string }) => {
		if (!forkPlan) throw new Error("Unexpected transcript fork");
		return forkPlan(id, options);
	},
	query: (request: QueryRequest) => {
		requests.push(request);
		async function* run() {
			yield { type: "system", subtype: "init", session_id: "parent-session" };
			yield { type: "stream_event", event: { type: "message_start", message: { id: "m-parent", usage: {} } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } };
			await releaseParent.promise;
			yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
			yield { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } };
			yield { type: "stream_event", event: { type: "message_stop" } };
			yield { type: "result", subtype: "success", is_error: false, result: "Hello" };
		}
		const iterator = queryPlan?.(request) ?? run();
		return Object.assign(iterator, {
			interrupt: async () => {},
			close: () => {},
			...(sdkHasUsage ? {
				async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
					// Claude Code rejects live usage in essential-traffic-only mode.
					const env = request.options.env ?? process.env;
					return {
						rate_limits_available: true,
						rate_limits: env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ? null : {
							five_hour: { utilization: 42, resets_at: null },
						},
					};
				},
			} : {}),
		});
	},
}));
// Dynamic import: the SDK mock above must be registered before index.ts loads.
const debugDir = mkdtempSync(join(tmpdir(), "claude-bridge-debug-"));
const debugPath = join(debugDir, "bridge.log");
const debugEnv = { CLAUDE_BRIDGE_DEBUG: "1", CLAUDE_BRIDGE_DEBUG_PATH: debugPath };
const previousDebugEnv = Object.fromEntries(Object.keys(debugEnv).map((key) => [key, process.env[key]]));
Object.assign(process.env, debugEnv);
const { __test, default: activate } = await import("../src/index.ts");
for (const [key, value] of Object.entries(previousDebugEnv)) {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

const model: Model = {
	id: "claude-sonnet-4-6", name: "Sonnet", api: "claude-bridge", provider: "claude-bridge", baseUrl: "claude-bridge",
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000, maxTokens: 16_000,
};

const lateChildResultContext: Context = {
	messages: [
		{ role: "user", content: "child task", timestamp: 1 },
		{ role: "assistant", content: [{ type: "toolCall", id: "child_call", name: "read", arguments: {} }], timestamp: 2 } as AssistantMessage,
		{ role: "toolResult", toolCallId: "child_call", toolName: "read", content: [{ type: "text", text: "late" }], isError: false, timestamp: 3 },
	],
};

let claudeDir = "";
let projectSettings: Settings;
const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
beforeAll(async () => {
	claudeDir = mkdtempSync(join(tmpdir(), "claude-bridge-provider-"));
	process.env.CLAUDE_CONFIG_DIR = claudeDir;
	const cwd = join(claudeDir, "project");
	mkdirSync(cwd);
	// Resume and delegation scenarios require an explicit opt-out of Hide Secrets.
	projectSettings = await Settings.loadReadOnly({
		cwd, agentDir: claudeDir, overrides: { "secrets.enabled": "off" },
	});
});
afterAll(() => {
	if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
	else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
	rmSync(claudeDir, { recursive: true, force: true });
	rmSync(debugDir, { recursive: true, force: true });
});

test.each([
	["an SDK without the experimental usage method reports no quota", false, undefined, null],
	["subscription usage works without a cached report", true, undefined, 42],
	["an explicit essential-traffic-only setting is respected", true, "1", null],
] as const)("%s", async (_name, supported, traffic, expectedUsed) => {
	const previous = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
	if (traffic === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
	else process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = traffic;
	sdkHasUsage = supported;
	try {
		let usage: NonNullable<Parameters<ExtensionAPI["registerProvider"]>[1]["usage"]>;
		activate({
			on() {},
			registerProvider(_name, config) { usage = config.usage!; },
			registerTool() {},
		} satisfies Pick<ExtensionAPI, "on" | "registerProvider" | "registerTool"> as ExtensionAPI);

		const report = await usage!.fetchUsage({ provider: "claude-bridge", credential: { type: "api_key" } }, { fetch });
		expect(report?.limits[0]?.amount.used ?? null).toBe(expectedUsed);
	} finally {
		sdkHasUsage = false;
		if (previous === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
		else process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = previous;
	}
});

test.each([
	["standalone completions use the caller's prompt", false, false],
	["session turns keep the Claude Code preset", true, false],
	["standalone completions do not forward a custom prompt under secret protection", false, true],
] as const)("%s", async (_name, stateful, protectSecrets) => {
	const systemPrompt = ["Write a short label for this task.", "Return only the label."];
	const options = useProvider("label");
	const settings = Settings.isolated();
	cfgSecretsEnabled.set(settings, protectSecrets ? "on" : "off");
	queryPlan = answer;
	try {
		await withActiveSettings(settings, () => __test.streamClaudeAgentSdk(
			model, { systemPrompt, messages: [user("review the release notes")] },
			{ ...options, providerSessionState: stateful ? options.providerSessionState : undefined, disableReasoning: true },
		).result());
		const sent = requests.at(-1)?.options.systemPrompt;
		if (stateful || protectSecrets) expect(sent).toMatchObject({ type: "preset", preset: "claude_code" });
		else expect(sent).toEqual(systemPrompt);
	} finally {
		queryPlan = undefined;
	}
});

test("a child tool replay leaves the parent's active stream and transcript intact", async () => {
	const options = useProvider("parent");
	const first = user("hi");
	const parentStream = __test.streamClaudeAgentSdk(model, { messages: [first] }, options);

	const sawFirstDelta = gate();
	const deltas: string[] = [];
	const parentDone = (async () => {
		for await (const event of parentStream) {
			if (event.type === "text_delta") {
				deltas.push(event.delta);
				sawFirstDelta.open();
			}
		}
		return parentStream.result();
	})();

	await sawFirstDelta.promise;
	queryPlan = answer;
	try {
		const child = await __test.streamClaudeAgentSdk(model, lateChildResultContext, useProvider("child")).result();
		expect(textOf(child)).toBe("resumed");
		releaseParent.open();
		const parentMessage = await parentDone;
		expect(deltas).toEqual(["Hel", "lo"]);
		expect(textOf(parentMessage)).toBe("Hello");
		const next = await __test.streamClaudeAgentSdk(model, { messages: [first, parentMessage, user("again", 10)] }, options).result();
		expect(textOf(next)).toBe("resumed");
		expect(requests.at(-1)?.options.resume).toBe("parent-session");
	} finally {
		releaseParent.open();
		queryPlan = undefined;
	}
});

function user(content: string, timestamp = 0): Context["messages"][number] {
	return { role: "user", content, timestamp };
}

function textOf(output: AssistantMessage) {
	return output.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
}

function useProvider(sessionId: string, providerSessionState = new Map<string, ProviderSessionState>()) {
	return { cwd: projectSettings.getCwd(), sessionId, providerSessionState };
}

async function* answer(request: QueryRequest) {
	yield { type: "system", subtype: "init", session_id: "test-session" };
	yield { type: "result", subtype: "success", is_error: false, result: request.options.resume ? "resumed" : "answered" };
}

test("OMP can request an isolated compaction summary even while a live Claude request owns the session", async () => {
	const options = useProvider("summary");
	const started = gate();
	const release = gate();
	queryPlan = async function* (request) {
		if (request.options.persistSession === false) {
			if (request.options.resume || request.options.mcpServers || request.options.tools?.length ||
				!request.options.strictMcpConfig || request.options.settingSources?.length !== 0 ||
				typeof request.prompt !== "string" || !request.prompt.includes("earlier work")) {
				throw new Error("Summary did not use its isolated input");
			}
			yield { type: "result", subtype: "success", is_error: false, result: "Summary of earlier work", usage: {
				input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 0,
			} };
			return;
		}
		if (request.prompt !== "keep this turn") throw new Error("Summary was sent as a live turn");
		started.open();
		await release.promise;
		yield* answer(request);
	};
	try {
		const live = __test.streamClaudeAgentSdk(model, { messages: [user("keep this turn")] }, options).result();
		await started.promise;
		expect(await generateSummary([user("earlier work")], model, 4096, "unused", undefined, undefined, undefined, {
			...options,
			async completeImpl(summaryModel, context, requestOptions) {
				const result = await __test.streamClaudeAgentSdk(summaryModel, context, { ...requestOptions, cwd: options.cwd }).result();
				expect(result.usage.totalTokens).toBe(35);
				return result;
			},
		})).toBe("Summary of earlier work");
		release.open();
		expect(textOf(await live)).toBe("answered");
	} finally {
		release.open();
		queryPlan = undefined;
	}
});

test("unchanged quota warnings are shown once across Claude requests, not across resets or blocks", async () => {
	const options = useProvider("quota-warning");
	const notices: string[] = [];
	let beforeRequest: (event: { payload: unknown }, ctx: unknown) => void = () => {};
	activate({
		on(event: string, handler: typeof beforeRequest) {
			if (event === "before_provider_request") beforeRequest = handler;
		},
		registerProvider() {},
		registerTool() {},
	} as unknown as ExtensionAPI);
	const warning = { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.85, resetsAt: 1_800_000_000 };
	let quota = warning;
	queryPlan = async function* (request) {
		yield { type: "rate_limit_event", rate_limit_info: { ...warning, rateLimitType: "overage", utilization: 0.89, isUsingOverage: false } };
		yield { type: "rate_limit_event", rate_limit_info: quota };
		yield* answer(request);
	};
	try {
		for (const info of [warning, warning, { ...warning, resetsAt: warning.resetsAt + 3600 }, { ...warning, status: "rejected" }]) {
			quota = info;
			await __test.streamClaudeAgentSdk(model, { messages: [user("answer")] }, {
				...options,
				onPayload: payload => { beforeRequest({ payload }, { cwd: options.cwd, ui: { notify: (message: string) => notices.push(message) } }); },
			}).result();
		}
		expect(notices.map(message => message.split(" — ")[0])).toEqual([
			"Claude rate limit warning: 85% used (five_hour)",
			"Claude rate limit warning: 85% used (five_hour)",
			"Claude rate limited (five_hour)",
		]);
	} finally {
		queryPlan = undefined;
	}
});

test("prediction and recap fork with the main tool schemas but cannot execute tools", async () => {
	const options = useProvider("main");
	const first = user("initial", 1);
	const tools = [{ name: "write", description: "Write a file", parameters: { type: "object", properties: { path: { type: "string" } } } }] as Context["tools"];
	let mainTools: unknown;
	queryPlan = async function* ({ options: request }) {
		const id = request.forkSession ? "side-claude" : request.resume ?? "main-claude";
		const server = request.mcpServers?.["custom-tools"];
		if (!server || !("instance" in server)) throw new Error("Expected the main MCP definitions");
		const instance = server.instance as unknown as { tools: {
			name: string; description: string; inputSchema: Record<string, z.ZodType>; handler(input: object): Promise<unknown>;
		}[] };
		const schemas = instance.tools.map(({ name, description, inputSchema }) => ({
			name, description, schema: z.toJSONSchema(z.object(inputSchema)),
		}));
		if (request.forkSession) {
			expect(schemas).toEqual(mainTools);
			const call = { name: "mcp__custom-tools__write", id: "side-write", input: { path: "must-not-write" } };
			const signal = new AbortController().signal;
			const hook = request.hooks?.PreToolUse?.[0]?.hooks[0];
			expect(await hook?.({
				hook_event_name: "PreToolUse", session_id: id, transcript_path: "", cwd: options.cwd,
				tool_name: call.name, tool_input: call.input, tool_use_id: call.id,
			}, call.id, { signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
			const decision = await request.canUseTool!(call.name, call.input, {
				signal, toolUseID: call.id, mcpServer: { name: "custom-tools", source: "sdk" },
			});
			expect(decision).toMatchObject({ behavior: "deny" });
			expect(await instance.tools[0].handler({ ...call.input, __omp_tool_use_id: call.id })).toMatchObject({ isError: true });
			yield { type: "assistant", message: { id: "attempt", content: [{ type: "tool_use", ...call }] } };
		} else {
			mainTools = schemas;
		}
		yield { type: "result", subtype: "success", is_error: false, result: id, session_id: id };
	};
	try {
		const reply = await __test.streamClaudeAgentSdk(model, { messages: [first], tools }, options).result();
		const history = [first, reply];
		for (const [index, prompt] of ["predict the next input", "recap the session"].entries()) {
			const side = await __test.streamClaudeAgentSdk(model, { messages: [...history, user(prompt, index + 2)], tools }, {
				...options, sessionId: `main:side:${index}`, parentSessionId: options.sessionId,
			}).result();
			expect(textOf(side)).toBe("side-claude");
			expect(requests.at(-1)?.options.resume).toBe("main-claude");
		}
		const next = await __test.streamClaudeAgentSdk(model, { messages: [...history, user("continue", 4)], tools }, options).result();
		expect(textOf(next)).toBe("main-claude");
		expect(requests.at(-1)?.options.resume).toBe("main-claude");
	} finally {
		queryPlan = undefined;
	}
});

test.each([false, true])("tool continuation cancels before or after dispatch (already aborted: %s)", async (alreadyAborted) => {
	const waiting = gate();
	const initial = new AbortController();
	const continuation = new AbortController();
	const options = useProvider("cancel-continuation");
	const first = user("read a file");
	const tools = [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }] as Context["tools"];
	queryPlan = async function* () {
		yield { type: "assistant", message: { id: "tool", content: [
			{ type: "tool_use", id: "call", name: "mcp__custom-tools__read", input: {} },
		] } };
		await waiting.promise;
		yield { type: "result", subtype: "success", is_error: false, result: "finished" };
	};
	try {
		const call = await __test.streamClaudeAgentSdk(model, { messages: [first], tools }, { ...options, signal: initial.signal }).result();
		expect(call.stopReason).toBe("toolUse");
		if (alreadyAborted) continuation.abort();
		const result = __test.streamClaudeAgentSdk(model, { tools, messages: [first, call, {
			role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: 2,
		}] }, { ...options, signal: continuation.signal }).result();
		if (!alreadyAborted) continuation.abort();
		const outcome = await Promise.race([
			result.then((output) => output.stopReason),
			setImmediate("still waiting for SDK"),
		]);
		expect(outcome).toBe("aborted");

		queryPlan = async function* ({ options }) {
			const result = options.mcpServers?.["custom-tools"] ? "read available" : "read unavailable";
			yield { type: "result", subtype: "success", is_error: false, result };
		};
		const next = await __test.streamClaudeAgentSdk(model, { messages: [user("try again")], tools }, options).result();
		expect(textOf(next)).toBe("read available");
	} finally {
		waiting.open();
		queryPlan = undefined;
	}
});

function convertIrcContext(messages: ContextEvent["messages"]): Context["messages"] {
	let contextHandler: ((event: ContextEvent, ctx: { model: Model }) => ContextEventResult | undefined) | undefined;
	activate({
		on(name: string, handler: NonNullable<typeof contextHandler>) {
			if (name === "context") contextHandler = handler;
		},
		registerProvider() {},
		registerTool() {},
	} as unknown as ExtensionAPI);
	return convertToLlm(contextHandler?.({ type: "context", messages }, { model })?.messages ?? messages);
}

test.each(["compacted", "redirected by parent IRC", "redirected by peer IRC", "steered by the user"] as const)("a tool turn %s applies the latest instructions before continuing", async (kind) => {
	const compacted = kind === "compacted";
	const byUser = kind === "steered by the user";
	const byPeer = kind === "redirected by peer IRC";
	const options = useProvider(kind);
	const tools = [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }] as Context["tools"];
	const intro: Context["messages"][number] = { role: "developer", content: [{ type: "text", text: "persistent instructions" }], timestamp: 1 };
	const stop = byPeer ? "Peer request: stop after this result." : '[Wait interrupted by message]\n<irc from="parent" agent="Main">\nStop after this result.\n</irc>';
	const firstSteer = "Stop before running another tool.";
	const secondSteer = "Check the attached image instead.";
	const waiting = gate();
	const oldResult = Promise.withResolvers<unknown>();
	queryPlan = async function* ({ options: sdk, prompt }) {
		if (sdk.resume) {
			expect(sdk.resume).not.toBe("old-uncompacted-session");
			const transcript = readFileSync(getSessionPath(sdk.resume, options.cwd, claudeDir), "utf8");
			expect(transcript).not.toContain(stop);
			expect(transcript).not.toContain(firstSteer);
			expect(transcript).not.toContain(secondSteer);
			expect(compacted).toBe(true);
			expect(transcript).toContain("summary of the earlier conversation");
			expect(transcript).not.toContain("discarded full history");
			expect(transcript).toContain('"type":"tool_result"');
			expect(transcript.match(/the actual file contents/g)).toHaveLength(1);
			expect(transcript.match(/the other completed result/g)).toHaveLength(1);
			expect(sdk.mcpServers?.["custom-tools"]).toBeDefined();
			const events = [
				{ id: "first", usage: { input_tokens: 3, cache_read_input_tokens: 20, cache_creation_input_tokens: 7 } },
				{ id: "second", usage: { input_tokens: 2, cache_read_input_tokens: 40, cache_creation_input_tokens: 8 } },
			];
			for (const message of events) yield { type: "stream_event", event: { type: "message_start", message } };
			yield { type: "result", subtype: "success", is_error: false, result: "answered from the rebuilt history" };
			return;
		}
		yield { type: "system", subtype: "init", session_id: "old-uncompacted-session" };
		yield { type: "assistant", message: { id: "call", content: [
			{ type: "tool_use", id: "call_compact", name: "mcp__custom-tools__read", input: {} },
			{ type: "tool_use", id: "call_parallel", name: "mcp__custom-tools__read", input: {} },
		] } };
		const decision = await sdk.canUseTool!("mcp__custom-tools__read", {}, {
			signal: new AbortController().signal, toolUseID: "call_compact", mcpServer: { name: "custom-tools", source: "sdk" },
		});
		if (decision.behavior !== "allow") throw new Error("The bridge rejected its own tool");
		const server = sdk.mcpServers?.["custom-tools"];
		if (!server || !("instance" in server)) throw new Error("Expected an SDK MCP server");
		const instance = server.instance as unknown as { tools: { handler(input: object): Promise<unknown> }[] };
		let delivered = false;
		const result = instance.tools[0].handler(decision.updatedInput ?? {}).then(value => {
			delivered = true;
			return value;
		});
		const parallel = await sdk.canUseTool!("mcp__custom-tools__read", {}, {
			signal: new AbortController().signal, toolUseID: "call_parallel", mcpServer: { name: "custom-tools", source: "sdk" },
		});
		if (parallel.behavior !== "allow") throw new Error("Expected approval for the parallel tool");
		const other = instance.tools[0].handler(parallel.updatedInput ?? {});
		if (typeof prompt === "string") throw new Error("Expected streamed input");
		const input = prompt[Symbol.asyncIterator]();
		await input.next();
		waiting.open();
		if (!compacted) {
			await setImmediate();
			expect(delivered).toBe(false);
			const sent = await input.next();
			expect(sent.value?.priority).toBe("next");
			expect(sent.value?.message.content).toEqual(byUser ? [
				{ type: "text", text: firstSteer },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
				{ type: "text", text: secondSteer },
			] : stop);
			const advance = input.next();
			expect(await other).toMatchObject({ content: [{ text: "the other completed result" }] });
			yield { type: "result", subtype: "success", is_error: false, result: "answered after the steer" };
			await advance;
		}
		oldResult.resolve(await result);
		yield { type: "result", subtype: "success", is_error: false, result: "answered from the old history" };
	};
	try {
		const call = await __test.streamClaudeAgentSdk(model, { messages: [intro, user("discarded full history", 2)], tools }, options).result();
		expect(call.stopReason).toBe("toolUse");
		await waiting.promise;
		const logOffset = readFileSync(debugPath, "utf8").length;
		const summary = { ...user("summary of the earlier conversation", 3), role: "user" as const, historyRewriteAt: 3 };
		const steer: Context["messages"][number] = { role: "user", attribution: "agent", content: stop, timestamp: 5, parentIrc: { from: "Main", body: "Stop after this result." } };
		const messages: ContextEvent["messages"] = [intro, compacted ? summary : user("discarded full history", 2), call, {
			role: "toolResult", toolCallId: "call_compact", toolName: "read", content: [{ type: "text", text: "the actual file contents" }], isError: false, timestamp: 4,
		}];
		if (byUser) messages.push(user(firstSteer, 5));
		else if (byPeer) messages.push({
			role: "custom", customType: "irc:incoming", attribution: "agent", content: stop, display: true, timestamp: 5,
			details: { id: "direct", from: "Peer", message: stop },
		});
		else if (!compacted) messages.push(steer);
		messages.push({ role: "toolResult", toolCallId: "call_parallel", toolName: "read", content: [{ type: "text", text: "the other completed result" }], isError: false, timestamp: 6 });
		if (byUser) messages.push({
			role: "user", content: [{ type: "image", mimeType: "image/png", data: "aGk=" }, { type: "text", text: secondSteer }], timestamp: 7,
		});
		const outcome = await __test.streamClaudeAgentSdk(model, { tools, messages: convertIrcContext(messages) }, options).result();
		if (!compacted) {
			expect(textOf(outcome)).toBe("answered after the steer");
			expect(requests.at(-1)?.options.resume).toBeUndefined();
			return;
		}
		expect(textOf(outcome)).toBe("answered from the rebuilt history");
		expect(await oldResult.promise).toMatchObject({ isError: true });
		expect(outcome.usage.totalTokens).toBe(80);
		const log = readFileSync(debugPath, "utf8").slice(logOffset);
		expect(log).toContain("syncResult: path=rebuild");
		expect(log).toMatch(/usage: requestInput=30\b[^\n]*cumulativeTotal=30\b/);
		expect(log).toMatch(/usage: requestInput=50\b[^\n]*cumulativeTotal=80\b/);
	} finally {
		queryPlan = undefined;
	}
});

test("an unreported latest request does not inherit occupancy from an earlier request", async () => {
	queryPlan = async function* () {
		yield { type: "stream_event", event: { type: "message_start", message: {
			id: "first", usage: { input_tokens: 2000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 8000 },
		} } };
		yield { type: "stream_event", event: { type: "message_delta", delta: {}, usage: { output_tokens: 2000 } } };
		yield { type: "stream_event", event: { type: "message_start", message: { id: "latest", usage: {} } } };
		yield { type: "stream_event", event: { type: "message_delta", delta: {}, usage: { output_tokens: 1000 } } };
		yield { type: "result", subtype: "success", is_error: false, result: "done" };
	};
	try {
		const outcome = await __test.streamClaudeAgentSdk(model, { messages: [user("check context")] }).result();
		expect(outcome.usage.contextTokens).toBeUndefined();
		expect(outcome.usage.totalTokens).toBe(93_000);
	} finally {
		queryPlan = undefined;
	}
});

test.each(["assistant", "stream_event"])("the SDK result supplies missing final answer text after an external tool (%s)", async (kind) => {
	queryPlan = async function* () {
		yield { type: "assistant", message: { id: "external", content: [
			{ type: "text", text: "Looking up. " },
			{ type: "tool_use", name: "mcp__remote__fetch", id: "lookup", input: {} },
		] } };
		const thinking = { type: "thinking", thinking: "reasoning", signature: "sig" };
		if (kind === "stream_event") {
			yield { type: "stream_event", event: { type: "message_start", message: { id: "final", usage: {} } } };
			yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: thinking } };
			yield { type: "stream_event", event: { type: "content_block_stop", index: 0 } };
		}
		yield { type: "assistant", message: { id: "final", content: [thinking] } };
		yield { type: "result", subtype: "success", is_error: false, result: "visible answer" };
	};
	try {
		const output = await __test.streamClaudeAgentSdk(model, { messages: [user("answer")] }, useProvider("result-text")).result();
		expect(textOf(output)).toBe("Looking up. visible answer");
	} finally {
		queryPlan = undefined;
	}
});

test.each([
	["off", true, "disk", undefined],
	["auto", true, "project", []],
	["auto", false, undefined, []],
	["on", true, undefined, []],
	[false, true, "disk", undefined],
	[true, true, undefined, []],
] as const)("project instruction loading with Hide Secrets set to %s (session: %s)", async (mode, stateful, source, settingSources) => {
	const cwd = mkdtempSync(join(claudeDir, "instruction-loading-"));
	const disk = "Disk-only project instruction";
	const project = "OMP-rendered project instruction";
	const suffix = "Adjacent host-only context";
	writeFileSync(join(cwd, "AGENTS.md"), disk);
	// Also exercise legacy hosts that returned booleans.
	const setting = spyOn(cfgSecretsEnabled, "get").mockReturnValue(mode as SecretsMode);
	queryPlan = answer;
	try {
		const options = useProvider("instruction-loading");
		await __test.streamClaudeAgentSdk(model, {
			systemPrompt: ["Host prompt", `<project-context>\n${project}\n</project-context>\n\n${suffix}`],
			messages: [user("answer")],
		}, { ...options, cwd, providerSessionState: stateful ? options.providerSessionState : undefined }).result();
		const sent = requests.at(-1)?.options;
		expect(sent?.settingSources).toEqual(settingSources);
		const prompt = JSON.stringify(sent?.systemPrompt) ?? "";
		expect(prompt.includes(disk)).toBe(source === "disk");
		expect(prompt.includes(project)).toBe(source === "project");
		expect(prompt).not.toContain(suffix);
	} finally {
		setting.mockRestore();
		queryPlan = undefined;
	}
});

test("secret protection rebuilds previously unprotected Claude history", async () => {
	const options = useProvider("protected-resume");
	const original = user("original secret fixture", 1);
	queryPlan = answer;
	try {
		const previous = await __test.streamClaudeAgentSdk(model, { messages: [original] }, options).result();
		const settings = Settings.isolated();
		cfgSecretsEnabled.set(settings, "on");
		queryPlan = async function* (request) {
			const id = request.options.resume;
			const transcript = id && id !== "test-session" ? readFileSync(getSessionPath(id, options.cwd, claudeDir), "utf8") : "";
			const result = transcript.includes("protected placeholder") && !transcript.includes("original secret fixture") ? "protected" : "stale history";
			yield { type: "result", subtype: "success", is_error: false, result };
		};
		const messages = [{ ...original, content: "protected placeholder" }, previous, user("again", 2)];
		const output = await withActiveSettings(settings, () => __test.streamClaudeAgentSdk(model, { messages }, options).result());
		expect(textOf(output)).toBe("protected");
	} finally {
		queryPlan = undefined;
	}
});

test("a replayed tool result makes a model call with its result in the imported history", async () => {
	queryPlan = answer;
	try {
		const options = useProvider("retry");
		const output = await __test.streamClaudeAgentSdk(model, lateChildResultContext, options).result();
		expect(textOf(output)).toBe("resumed");
		const resume = requests.at(-1)?.options.resume;
		expect(resume).toBeString();
		expect(readFileSync(getSessionPath(resume!, options.cwd, claudeDir), "utf8")).toContain("late");
	} finally {
		queryPlan = undefined;
	}
});

test("disposing a child session cannot invalidate the parent's Claude conversation", async () => {
	queryPlan = answer;
	try {
		const options = useProvider("parent");
		const child = useProvider("child");
		const first = user("initial");
		const output = await __test.streamClaudeAgentSdk(model, { messages: [first] }, options).result();
		await __test.streamClaudeAgentSdk(model, { messages: [user("child only")] }, child).result();
		for (const state of child.providerSessionState.values()) state.close();
		child.providerSessionState.clear();
		const next = await __test.streamClaudeAgentSdk(model, { messages: [first, output, user("again", 2)] }, options).result();
		expect(textOf(next)).toBe("resumed");
		expect(requests.at(-1)?.options.resume).toBe("test-session");
	} finally {
		queryPlan = undefined;
	}
});

test.each(["live", "restart", "restart with a noncanonical ID", "restart after rotation", "missing source", "fresh", "protected"] as const)("uses the right history when diverging from a saved session (%s)", async (scenario) => {
	const artifacts = mkdtempSync(join(claudeDir, "branch-points-"));
	const cwd = join(claudeDir, "project");
	const savedId = "saved-session";
	const tools = [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }] as Context["tools"];
	const settings = Settings.isolated();
	cfgSecretsEnabled.set(settings, "off");
	function open(sessionId: string) {
		let beforeRequest: (event: { payload: unknown }, ctx: unknown) => void = () => {};
		activate({
			on(event: string, handler: typeof beforeRequest) {
				if (event === "before_provider_request") beforeRequest = handler;
			},
			registerProvider() {},
			registerTool() {},
		} as unknown as ExtensionAPI);
		const sessionManager = {
			getSessionId: () => savedId,
			getSessionFile: () => join(artifacts, "session.jsonl"),
			getArtifactsDir: () => artifacts,
		};
		return {
			...useProvider(sessionId),
			onPayload: (payload: unknown) => beforeRequest({ payload }, { cwd, sessionManager }),
		};
	}
	const initialTransport = scenario === "restart with a noncanonical ID" || scenario === "restart after rotation" ? "existing-transport" : savedId;
	let options = open(initialTransport);
	const ask = (messages: Context["messages"]) => withActiveSettings(settings, () =>
		__test.streamClaudeAgentSdk(model, { messages, tools }, options).result());
	const initial = user("first question", 1);
	const originalId = "11111111-1111-4111-8111-111111111111";
	const completedUuid = "22222222-2222-4222-8222-222222222222";
	const requestsBefore = requests.length;
	const expectFork = scenario !== "fresh" && scenario !== "protected";
	const expectNative = expectFork && scenario !== "missing source";
	let forkAttempts = 0;
	forkPlan = async (id, forkOptions) => {
		forkAttempts++;
		expect(id).toBe(originalId);
		expect(forkOptions).toEqual({ dir: cwd, upToMessageId: completedUuid });
		if (!expectNative) throw new Error("Source transcript unavailable");
		return { sessionId: "forked-claude" };
	};
	queryPlan = async function* ({ prompt, options: sdk }) {
		const input = typeof prompt === "string" ? undefined : prompt[Symbol.asyncIterator]();
		const content = typeof prompt === "string" ? prompt : (await input?.next())?.value?.message.content;
		if (content !== initial.content) {
			expect(content).toBe("try another branch");
			if (!expectNative) {
				const transcript = readFileSync(getSessionPath(sdk.resume!, cwd, claudeDir), "utf8");
				expect(transcript).toContain("first answer");
				expect(transcript).not.toContain("second answer");
			} else {
				expect(sdk.resume).toBe("forked-claude");
			}
			yield { type: "result", subtype: "success", is_error: false, result: "alternate answer" };
			return;
		}
		yield { type: "assistant", uuid: completedUuid, message: { id: "first", content: [{ type: "text", text: "first answer" }] } };
		yield { type: "result", subtype: "success", is_error: false, session_id: originalId };
		const followup = await input?.next();
		expect(followup?.value?.message.content).toBe("second question");
		yield { type: "assistant", uuid: "33333333-3333-4333-8333-333333333333", message: { id: "second", content: [{ type: "text", text: "second answer" }] } };
		yield { type: "result", subtype: "success", is_error: false, session_id: originalId };
	};
	try {
		const first = await ask([initial]);
		expect(textOf(first)).toBe("first answer");
		const second = await ask([initial, first, user("second question", 2)]);
		expect(textOf(second)).toBe("second answer");
		expect(requests.length - requestsBefore).toBe(1);

		if (scenario !== "live") {
			for (const state of options.providerSessionState.values()) state.close();
			options = open(scenario === "fresh" ? "rotated-transport" : scenario === "restart after rotation" ? savedId : initialTransport);
		}
		if (scenario === "protected") cfgSecretsEnabled.set(settings, "on");

		const alternate = await ask([initial, first, user("try another branch", 3)]);
		expect(textOf(alternate)).toBe("alternate answer");
		expect(requests.length - requestsBefore).toBe(2);
		expect(forkAttempts).toBe(expectFork ? 1 : 0);
		if (scenario === "fresh" || scenario === "protected") {
			expect(() => readFileSync(join(artifacts, "claude-bridge-anchors-v1.json"), "utf8")).toThrow(/ENOENT/);
		}
	} finally {
		for (const state of options.providerSessionState.values()) state.close();
		forkPlan = undefined;
		queryPlan = undefined;
	}
});

test("AskClaude errors and early cancellation are tool failures", async () => {
	let tool: Parameters<ExtensionAPI["registerTool"]>[0];
	activate({ on() {}, registerProvider() {}, registerTool(definition: typeof tool) { tool = definition; } } as unknown as ExtensionAPI);
	const ctx = { cwd: join(claudeDir, "project"), getSystemPrompt: () => [] } as unknown as Parameters<typeof tool.execute>[4];
	queryPlan = async function* () {
		yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["provider rejected the query"] };
	};
	try {
		const result = await tool.execute("err", { prompt: "delegate", isolated: true }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("provider rejected the query") }]);
		const before = requests.length;
		const cancelled = await tool.execute("abort", { prompt: "delegate", isolated: true }, AbortSignal.abort(), undefined, ctx);
		expect(cancelled.isError).toBe(true);
		expect(requests).toHaveLength(before);
	} finally {
		queryPlan = undefined;
	}
});

test("the native close boundary rebuilds /fresh history and does not resurrect /clear history", async () => {
	queryPlan = answer;
	try {
		const options = useProvider("original");
		const first = user("remember before reset");
		const reply = await __test.streamClaudeAgentSdk(model, { messages: [first] }, options).result();
		for (const state of options.providerSessionState.values()) state.close();
		options.providerSessionState.clear();
		const fresh = useProvider("fresh", options.providerSessionState);
		await __test.streamClaudeAgentSdk(model, { messages: [first, reply, user("after fresh", 3)] }, fresh).result();
		const resume = requests.at(-1)?.options.resume;
		expect(resume).toBeString();
		expect(resume).not.toBe("test-session");
		expect(readFileSync(getSessionPath(resume!, options.cwd, claudeDir), "utf8")).toContain("remember before reset");
		for (const state of options.providerSessionState.values()) state.close();
		options.providerSessionState.clear();
		const clear = useProvider("clear", options.providerSessionState);
		await __test.streamClaudeAgentSdk(model, { messages: [user("after clear", 4)] }, clear).result();
		expect(requests.at(-1)?.options.resume).toBeUndefined();
	} finally {
		queryPlan = undefined;
	}
});

test.each([
	"Each listed tool is also a command in `bash`: run `<tool> --help`.",
	"The commands documented below (not the Tool Inventory above) run inside `bash`: `<tool-name> <positional> [--flag value]`; `<tool-name> --help` prints usage derived from its schema.",
])("Claude can discover OMP tool commands through its bridged bash tool (%s)", async leadIn => {
	const options = useProvider("tool-commands");
	const context: Context = {
		messages: [user("find the mounted tools")],
		tools: [{ name: "bash", description: "Run a shell command", parameters: { type: "object", properties: {} } }] as Context["tools"],
		systemPrompt: [
			`# Tool Commands\n${leadIn}\n\n## More commands (help on demand)\n- \`ast\` — Search syntax trees\n\n⁂ Tool Policy\nUnrelated host policy`,
			"<project-context>\nUnrelated project context\n</project-context>\n\n## MCP Tool Commands\n\nRun each as a command with the bash tool.\n- fixture search → `mcp__fixture__search` — Search fixtures\n\n## MCP Server Instructions\nUnrelated server instructions",
		],
	};
	queryPlan = answer;
	try {
		const output = await __test.streamClaudeAgentSdk(model, context, options).result();
		expect(textOf(output)).toBe("answered");
		const server = requests.at(-1)?.options.mcpServers?.["custom-tools"];
		expect(server).toHaveProperty("instance");
		if (!server || !("instance" in server)) throw new Error("Expected an SDK MCP server");
		// The SDK mock above stores its original tool definitions as the instance.
		const instance = server.instance as unknown as { tools: { name: string; description: string }[] };
		const bash = instance.tools.find((tool) => tool.name === "bash");
		expect(bash?.description).toContain("`mcp__custom-tools__bash`");
		expect(bash?.description).toContain("`ast` — Search syntax trees");
		expect(bash?.description).toContain("`mcp__fixture__search` — Search fixtures");
		expect(bash?.description).not.toContain("Unrelated");
		await __test.streamClaudeAgentSdk(model, context, { ...options, toolChoice: "none" }).result();
		expect(requests.at(-1)?.options.mcpServers).toBeUndefined();
	} finally {
		queryPlan = undefined;
	}
});

test("malformed OMP prompt sections are logged without appending their contents", async () => {
	const options = useProvider("malformed-prompt");
	const context: Context = {
		messages: [user("continue")],
		tools: [{ name: "bash", description: "Run a shell command", parameters: { type: "object", properties: {} } }] as Context["tools"],
		systemPrompt: [
			"Renamed lead-in\n<skills>\n- private fixture skill\n</skills>\n\n# Tool Commands\nReworded commands\n\n⁂ Tool Policy",
			"<project-context>\nFixture project\n</project-context>\n\n## MCP Tool Commands\n\nReworded routes",
		],
	};
	const logOffset = readFileSync(debugPath, "utf8").length;
	queryPlan = answer;
	try {
		const output = await __test.streamClaudeAgentSdk(model, context, options).result();
		expect(textOf(output)).toBe("answered");
		const sent = requests.at(-1)?.options;
		expect(JSON.stringify(sent?.systemPrompt)).not.toContain("private fixture skill");
		const server = sent?.mcpServers?.["custom-tools"];
		if (!server || !("instance" in server)) throw new Error("Expected an SDK MCP server");
		const instance = server.instance as unknown as { tools: { description: string }[] };
		expect(instance.tools[0].description).toBe("Run a shell command");
		const log = readFileSync(debugPath, "utf8").slice(logOffset);
		expect(log).toContain("malformed OMP skills section (missing lead-in)");
		expect(log).toContain("malformed OMP Tool Commands section");
		expect(log).toContain("malformed OMP MCP Tool Commands section");
		expect(log).not.toContain("private fixture skill");
	} finally {
		queryPlan = undefined;
	}
});

test("a skipped MCP call cannot shift another result; external tools and deferred notices stay on their own paths", async () => {
	const source = { name: "custom-tools", source: "sdk" };
	const local = "mcp__custom-tools__read";
	const input = { path: "example.txt" };
	const first = user("check both");
	const options = useProvider("tools");
	const tools = [{ name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }] as Context["tools"];
	const pricedModel = { ...model, cost: { input: 1, output: 10, cacheRead: 2, cacheWrite: 3 } };
	const observed = Promise.withResolvers<unknown>();
	queryPlan = async function* (request) {
		if (request.options.resume) {
			expect(request.options.resume).toBe("mcp-test-session");
			if (typeof request.prompt === "string") throw new Error("Expected an image in the deferred notice");
			const [sent] = await Array.fromAsync(request.prompt);
			expect(sent?.message.content).toEqual([
				{ type: "text", text: "deferred notice" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
				{ type: "text", text: "IRC broadcast" },
				{ type: "text", text: "IRC progress" },
			]);
			yield { type: "stream_event", event: { type: "message_start", message: {
				id: "notice", usage: { input_tokens: 1000, cache_read_input_tokens: 98_000 },
			} } };
			yield { type: "stream_event", event: { type: "message_delta", delta: {}, usage: { output_tokens: 1000 } } };
			yield { type: "result", subtype: "success", is_error: false, result: "notice received" };
			return;
		}
		yield { type: "system", subtype: "init", session_id: "mcp-test-session" };
		yield { type: "stream_event", event: { type: "message_start", message: { id: "external", usage: {} } } };
		yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "mcp__remote__fetch", id: "external", input: {} } } };
		yield { type: "stream_event", event: { type: "message_stop" } };
		yield { type: "stream_event", event: { type: "message_start", message: { id: "bridge", usage: {} } } };
		for (const [index, id] of ["skipped", "accepted"].entries()) {
			yield { type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "tool_use", name: local, id, input } } };
			yield { type: "stream_event", event: { type: "content_block_stop", index } };
		}
		yield { type: "stream_event", event: { type: "message_stop" } };
		const decision = await request.options.canUseTool!(local, input, {
			signal: new AbortController().signal, toolUseID: "accepted", mcpServer: source,
		});
		if (!decision || decision.behavior !== "allow") throw new Error("The bridge rejected its own tool");
		const server = request.options.mcpServers?.[source.name];
		if (!server || !("instance" in server)) throw new Error("Expected an SDK MCP server");
		const instance = server.instance as unknown as { tools: { handler(input: object): Promise<unknown> }[] };
		observed.resolve(await instance.tools[0].handler(decision.updatedInput ?? {}));
		yield { type: "stream_event", event: { type: "message_start", message: {
			id: "after-tool", usage: { input_tokens: 2000, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 8000 },
		} } };
		yield { type: "stream_event", event: { type: "message_delta", delta: {}, usage: { output_tokens: 2000 } } };
		const replay = await Promise.race([instance.tools[0].handler(decision.updatedInput ?? {}), setImmediate("pending")]);
		expect(replay).toMatchObject({ isError: true });
		yield { type: "result", subtype: "success", is_error: false, result: "original, " };
	};
	try {
		const toolTurn = await __test.streamClaudeAgentSdk(pricedModel, { messages: [first], tools }, options).result();
		expect(toolTurn.content.map((block) => block.type === "toolCall" && block.id)).toEqual(["skipped", "accepted"]);
		const messages = convertIrcContext([
			first, toolTurn,
			{ role: "toolResult", toolCallId: "skipped", toolName: "read", content: [{ type: "text", text: "different result" }], isError: true, timestamp: 2 },
			{ role: "toolResult", toolCallId: "accepted", toolName: "read", content: [{ type: "text", text: "right result" }], isError: false, timestamp: 3 },
			{ role: "developer", content: "deferred notice", timestamp: 4 },
			{ role: "user", attribution: "agent", content: [{ type: "image", mimeType: "image/png", data: "aGk=" }], timestamp: 4 },
			{ role: "custom", customType: "irc:incoming", attribution: "agent", content: "IRC broadcast", display: true, timestamp: 5,
				details: { id: "broadcast", from: "Peer", broadcast: true } },
			{ role: "custom", customType: "irc:incoming", attribution: "agent", content: "IRC progress", display: true, timestamp: 6,
				details: { id: "progress", from: "Peer", progress: true } },
		]);
		const final = await __test.streamClaudeAgentSdk(pricedModel, { messages, tools }, options).result();
		expect(await observed.promise).toMatchObject({ content: [{ type: "text", text: "right result" }] });
		expect(textOf(final)).toBe("original, notice received");
		expect(final.usage).toMatchObject({ input: 3000, output: 3000, cacheRead: 178_000, cacheWrite: 8000, totalTokens: 192_000 });
		expect(final.usage.cost.total).toBeCloseTo(0.413, 8);
		const contextTokens = calculateContextTokens(final.usage);
		expect(contextTokens).toBe(100_000);
		expect(shouldCompact(contextTokens, model.contextWindow, { ...DEFAULT_COMPACTION_SETTINGS, thresholdTokens: 150_000 })).toBe(false);
		expect(shouldCompact(contextTokens, model.contextWindow, { ...DEFAULT_COMPACTION_SETTINGS, thresholdTokens: 99_999 })).toBe(true);
		expect(isUsageBackedContextOverflow(final, 100_000)).toBe(false);
		expect(isUsageBackedContextOverflow(final, 99_999)).toBe(true);
	} finally {
		queryPlan = undefined;
	}
}, 2000);

test.each(["auto", "on", true] as const)("AskClaude does not bypass Hide Secrets %s", async (mode) => {
	let tool: Parameters<ExtensionAPI["registerTool"]>[0];
	activate({ on() {}, registerProvider() {}, registerTool(definition: typeof tool) { tool = definition; } } as unknown as ExtensionAPI);
	const setting = spyOn(cfgSecretsEnabled, "get").mockReturnValue(mode as SecretsMode);
	const ctx = { cwd: join(claudeDir, "protected-worktree"), getSystemPrompt: () => [] } as unknown as Parameters<typeof tool.execute>[4];
	queryPlan = answer;
	try {
		const result = await tool.execute("protected", { prompt: "delegate", mode: "none", isolated: true }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("secret protection") }]);
	} finally {
		setting.mockRestore();
		queryPlan = undefined;
	}
});

test("AskClaude cannot run full mode in a worktree that forbids it", async () => {
	const previousHome = process.env.HOME;
	process.env.HOME = claudeDir;
	const cwd = join(claudeDir, "restricted-worktree");
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	writeFileSync(join(cwd, ".omp", "claude-bridge.json"), JSON.stringify({ askClaude: { allowFullMode: false } }));
	let tool: Parameters<ExtensionAPI["registerTool"]>[0];
	queryPlan = answer;
	try {
		activate({ on() {}, registerProvider() {}, registerTool(definition: typeof tool) { tool = definition; } } as unknown as ExtensionAPI);
		const ctx = { cwd, getSystemPrompt: () => [] } as unknown as Parameters<typeof tool.execute>[4];
		const result = await withActiveSettings(projectSettings, () =>
			tool.execute("restricted", { prompt: "delegate", mode: "full", isolated: true }, undefined, undefined, ctx));
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("full mode is disabled") }]);
	} finally {
		queryPlan = undefined;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("AskClaude receives current compaction history and removes only its temporary copy", async () => {
	let tool: Parameters<ExtensionAPI["registerTool"]>[0];
	activate({ on() {}, registerProvider() {}, registerTool(definition: typeof tool) { tool = definition; } } as unknown as ExtensionAPI);
	const before = user("discarded verbatim context");
	const cwd = join(claudeDir, "project");
	const branch = [
		{ type: "message", id: "before", parentId: null, timestamp: "2026-07-01T00:00:00Z", message: before },
		{ type: "compaction", id: "compact", parentId: "before", timestamp: "2026-07-01T00:01:00Z", summary: "maintain the existing build contract", firstKeptEntryId: "", tokensBefore: 500 },
		{ type: "message", id: "prior-decision", parentId: "compact", timestamp: "2026-07-01T00:02:00Z", message: user("preserve this cross-provider decision", 12) },
		{ type: "compaction", id: "remote", parentId: "prior-decision", timestamp: "2026-07-01T00:03:00Z", summary: "provider-only summary", firstKeptEntryId: "", tokensBefore: 600, preserveData: {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [],
				compactionItem: { type: "compaction", encrypted_content: "opaque fixture" },
			},
		} },
		{ type: "message", id: "latest", parentId: "remote", timestamp: "2026-07-01T00:04:00Z", message: user("latest decision", 13) },
	];
	const ctx = { cwd, getSystemPrompt: () => [], sessionManager: { getBranch: () => branch } } as unknown as Parameters<typeof tool.execute>[4];
	let temporaryFile: string | undefined;
	queryPlan = async function* ({ options }) {
		temporaryFile = getSessionPath(options.resume!, cwd, claudeDir);
		const transcript = readFileSync(temporaryFile, "utf8");
		expect(transcript).toContain("maintain the existing build contract");
		expect(transcript).toContain("latest decision");
		expect(transcript).toContain("preserve this cross-provider decision");
		expect(transcript).not.toContain("provider-only summary");
		expect(transcript).not.toContain("discarded verbatim context");
		expect(options.thinking).toEqual({ type: "disabled" });
		yield { type: "result", subtype: "success", is_error: false, result: "review complete" };
	};
	try {
		const result = await tool.execute("history", { prompt: "review latest decision", thinking: "off" }, undefined, undefined, ctx);
		expect(result.content).toEqual([{ type: "text", text: "review complete" }]);
		expect(() => readFileSync(temporaryFile!)).toThrow("ENOENT");
	} finally {
		queryPlan = undefined;
	}
});
