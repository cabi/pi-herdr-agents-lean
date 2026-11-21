/**
 * Tests for pi-herdr-agents-lean. Runs the real upstream extension
 * (pi-herdr-agents@3.12.1) against the harness through the lean wrapper.
 *
 * Covers: registration surface, op forwarding (every op reaches upstream,
 * lean-only fields stripped, write_task_models args merged), help content,
 * fill-in canonicalization (and its refusal to guess), spawn fill-ins,
 * upstream-schema validation order, tool-list stability across
 * upstream-schema validation order, tool-list stability across
 * session_start, blocked setActiveTools, the model catalog and roster rule
 * carried from upstream, and the subagent-child scenario.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness, makeCtx } from "./harness.ts";
import lean, {
	__capturedToolsForTests,
	__resetLeanStateForTests,
	__upstreamOwnerForTests,
	__stubCapturedDefForTests,
	makeUpstreamPi,
} from "../src/index.ts";
import { leanSubagentGuidelines } from "../src/lean-text.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const inventory = JSON.parse(readFileSync(join(root, "upstream-inventory.json"), "utf8"));
const upstreamByName = Object.fromEntries(inventory.tools.map((t: any) => [t.name, t]));
const PARENT_OPS = [
	"help",
	"list",
	"interrupt",
	"cancel",
	"send",
	"stop",
	"resume",
	"worktree_list",
	"worktree_remove",
	"write_task_models",
];
const UPSTREAM_TOOL_NAMES = inventory.tools.map((t: any) => t.name);

const savedEnv: Record<string, string | undefined> = {};
function setEnv(vars: Record<string, string | undefined>) {
	for (const [key, value] of Object.entries(vars)) {
		if (!(key in savedEnv)) savedEnv[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function bootParent(): Harness {
	__resetLeanStateForTests();
	setEnv({ PI_SUBAGENT_ID: undefined, PI_DENY_TOOLS: undefined });
	const harness = new Harness(join(root, "test"));
	lean(harness as any);
	return harness;
}

/** Stub an upstream tool's execute and record the arguments lean forwards. */
function stubForward(tool: string, calls: Array<{ tool: string; args: any }>) {
	const ok = __stubCapturedDefForTests(tool, {
		execute: async (_id: string, args: any) => {
			calls.push({ tool, args });
			return { content: [{ type: "text", text: `${tool} ok` }], details: {} };
		},
	});
	if (!ok) throw new Error(`[E_TEST] no captured upstream def: ${tool}`);
}

beforeAll(() => {
	// The lean module imports upstream at module load; make sure the parent
	// scenario is active for the initial import too.
	setEnv({ PI_SUBAGENT_ID: undefined, PI_DENY_TOOLS: undefined });
});

afterAll(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

// ---------------------------------------------------------------------------
// Registration surface
// ---------------------------------------------------------------------------

describe("registration (parent session)", () => {
	const harness = bootParent();

	it("registers exactly the two lean tools, in a stable order", () => {
		expect([...harness.tools.keys()]).toEqual(["subagent", "subagent_ops"]);
	});

	it("registers no upstream tool directly", () => {
		// "subagent" stays as the lean standalone spawn tool under its own name
		for (const name of UPSTREAM_TOOL_NAMES.filter((n: string) => n !== "subagent")) {
			expect(harness.tools.has(name)).toBe(false);
		}
	});

	it("keeps upstream commands and renderers (pass-through surface)", () => {
		for (const command of ["subagent", "subagents-init", "worktree"]) {
			expect(harness.commands).toContain(command);
		}
		for (const renderer of ["subagent_ping", "subagent_result", "subagent_status", "subagent_notice"]) {
			expect(harness.renderers).toContain(renderer);
		}
	});

	it("exposes every captured upstream tool as an op plus help", () => {
		const description = harness.tools.get("subagent_ops").description;
		for (const op of PARENT_OPS.filter((op) => op !== "help")) {
			expect(description).toContain(`- ${op}: `);
		}
		expect(description).toContain("- help:");
	});

	it("captures all upstream definitions for forwarding", () => {
		expect(__capturedToolsForTests().sort()).toEqual([...UPSTREAM_TOOL_NAMES].sort());
	});

	it("leans the texts without dropping the schema contract", () => {
		const subagent = harness.tools.get("subagent");
		const ops = harness.tools.get("subagent_ops");
		const upstreamSubagent = upstreamByName.subagent;

		expect(subagent.description.length).toBeLessThan(upstreamSubagent.description.length);
		expect(ops.description.length).toBeLessThan(
			inventory.tools
				.filter((t: any) => t.name !== "subagent")
				.reduce((sum: number, t: any) => sum + t.description.length, 0),
		);

		// subagent schema: same required, same properties, thinking enum kept,
		// worktree accepts a bare branch string, no long descriptions.
		expect(subagent.parameters.required).toEqual(upstreamSubagent.parameters.required);
		for (const key of Object.keys(upstreamSubagent.parameters.properties)) {
			expect(subagent.parameters.properties).toHaveProperty(key);
		}
		const thinkingConsts = subagent.parameters.properties.thinking.anyOf
			.map((s: any) => s.const)
			.filter((c: any) => c !== undefined);
		for (const c of upstreamSubagent.parameters.properties.thinking.anyOf.map((s: any) => s.const)) {
			expect(thinkingConsts).toContain(c);
		}
		expect(
			subagent.parameters.properties.worktree.anyOf.some(
				(s: any) => s.type === "string" && s.minLength === 1,
			),
		).toBe(true);
		// accept keeps its structure (required run, bounds) with one compact
		// lean description covering semantics the stripped sub-fields lose.
		expect(typeof subagent.parameters.properties.accept?.description).toBe("string");
		expect(subagent.parameters.properties.accept.required).toEqual(["run"]);
		const withDescription = Object.entries(subagent.parameters.properties)
			.filter(([, p]: any) => p.description)
			.map(([k]) => k);
		for (const key of withDescription) {
			expect(
				["agent", "skills", "tools", "cwd", "fork", "persistent", "notify", "interactive", "accept"],
			).toContain(key);
		}

		// ops schema: op not required (execute gives the clearer error), flat
		// common fields, args for the rare op.
		expect(ops.parameters.required).toBeUndefined();
		expect(ops.parameters.properties.op.type).toBe("string");
		for (const key of ["about", "id", "name", "message", "sessionPath", "autoExit", "target", "preserve", "args"]) {
			expect(ops.parameters.properties).toHaveProperty(key);
		}
	});

	it("replaces by name on re-boot instead of growing the tool list", () => {
		const harness2 = bootParent();
		expect([...harness2.tools.keys()]).toEqual(["subagent", "subagent_ops"]);
	});
});

// ---------------------------------------------------------------------------
// Op forwarding: every op reaches upstream execute
// ---------------------------------------------------------------------------

describe("op forwarding", () => {
	const harness = bootParent();
	const calls: Array<{ tool: string; args: any }> = [];

	it("forwards the simple ops with lean-only fields stripped", async () => {
		const cases: Array<[string, string, any, any]> = [
			["list", "subagents_list", { op: "list" }, {}],
			["interrupt", "subagent_interrupt", { op: "interrupt", id: "sp1" }, { id: "sp1" }],
			["cancel", "subagent_cancel", { op: "cancel", id: "sp1" }, { id: "sp1" }],
			["send", "subagent_send", { op: "send", id: "sp1", message: "hi" }, { id: "sp1", message: "hi" }],
			["stop", "subagent_stop", { op: "stop", id: "sp1" }, { id: "sp1" }],
			["resume", "subagent_resume", { op: "resume", sessionPath: "/tmp/s.jsonl", name: "R", autoExit: false }, { sessionPath: "/tmp/s.jsonl", name: "R", autoExit: false }],
			["worktree_list", "worktree_list", { op: "worktree_list" }, {}],
			["worktree_remove", "worktree_remove", { op: "worktree_remove", target: "../wt", preserve: true }, { target: "../wt", preserve: true }],
		];
		for (const [op, tool, call, expected] of cases) {
			stubForward(tool, calls);
			const result = await harness.callTool("subagent_ops", call);
			expect(result.details.leanOp, op).toBe(op);
			expect(calls.at(-1)!.tool, op).toBe(tool);
			expect(calls.at(-1)!.args, op).toEqual(expected);
		}
	});

	it("parses write_task_models args (JSON string) and forwards them", async () => {
		stubForward("subagents_write_task_models", calls);
		const wtm = {
			tasks: { coding: ["zai/glm-5.3"] },
			tasksThinking: { coding: "low" },
			tasksMeta: { generatedAt: "2026-02-06T00:00:00.000Z", method: "registry-only" },
		};
		await harness.callTool("subagent_ops", { op: "write_task_models", args: JSON.stringify(wtm) });
		expect(calls.at(-1)!.args).toEqual(wtm);

		// args as an object works too, direct fields win over parsed args
		await harness.callTool("subagent_ops", {
			op: "write_task_models",
			args: { ...wtm, tasksMeta: { generatedAt: "2026-01-01T00:00:00.000Z", method: "registry-only" } },
			tasksMeta: wtm.tasksMeta,
		});
		expect(calls.at(-1)!.args).toEqual(wtm);

		// invalid args fail before upstream with a clear message
		await expect(
			harness.callTool("subagent_ops", { op: "write_task_models", args: "{nope" }),
		).rejects.toThrow(/\[E_LEAN_ARGS\].*JSON object string/);
		await expect(
			harness.callTool("subagent_ops", { op: "write_task_models", args: "[1,2]" }),
		).rejects.toThrow(/\[E_LEAN_ARGS\].*JSON object/);
	});

	it("rejects args on ops that take flat parameters", async () => {
		await expect(
			harness.callTool("subagent_ops", { op: "list", args: "{}" }),
		).rejects.toThrow(/\[E_LEAN_ARGS\].*only used by op write_task_models/);
	});

	it("validates against the upstream schema before executing", async () => {
		stubForward("subagent_send", calls);
		await expect(harness.callTool("subagent_ops", { op: "send" })).rejects.toThrow(
			/\[E_LEAN_ARGS\].*send.*message.*op: help.*about: send/s,
		);
	});
});

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------

describe("help", () => {
	const harness = bootParent();

	it("returns the full upstream description, parameters, snippet, and guidelines", async () => {
		const send = upstreamByName.subagent_send;
		const result = await harness.callTool("subagent_ops", { op: "help", about: "send" });
		const text = result.content[0].text;
		expect(text).toContain("## description");
		expect(text).toContain(send.description);
		expect(text).toContain("## parameters");
		expect(text).toContain(JSON.stringify(send.parameters, null, 2));
		if (send.promptSnippet) {
			expect(text).toContain("## promptSnippet");
			expect(text).toContain(send.promptSnippet);
		}
		if (send.promptGuidelines?.length) {
			expect(text).toContain("## promptGuidelines");
			expect(text).toContain(send.promptGuidelines[0]);
		}
		expect(result.details.leanHelp).toBe("send");
	});

	it("accepts the upstream tool name and op aliases for about", async () => {
		const result = await harness.callTool("subagent_ops", {
			op: "help",
			about: "subagent_cancel",
		});
		expect(result.content[0].text).toContain(upstreamByName.subagent_cancel.description);
	});

	it("lists the ops when about is omitted", async () => {
		const result = await harness.callTool("subagent_ops", { op: "help" });
		const text = result.content[0].text;
		expect(result.details.leanHelp).toBe("list");
		for (const op of PARENT_OPS) expect(text).toContain(op);
	});

	it("rejects an unknown about value", async () => {
		await expect(
			harness.callTool("subagent_ops", { op: "help", about: "bogus" }),
		).rejects.toThrow(/\[E_LEAN_HELP_ABOUT\]/);
	});
});

// ---------------------------------------------------------------------------
// Fill-ins: canonicalization and inference (and refusal to guess)
// ---------------------------------------------------------------------------

describe("op fill-ins", () => {
	const harness = bootParent();
	const calls: Array<{ tool: string; args: any }> = [];

	it("canonicalizes case, separators, and the tool-name prefix", async () => {
		stubForward("subagents_list", calls);
		await harness.callTool("subagent_ops", { op: "List" });
		expect(calls.at(-1)!.tool).toBe("subagents_list");

		stubForward("subagent_stop", calls);
		await harness.callTool("subagent_ops", { op: "subagent_stop", id: "sp1" });
		expect(calls.at(-1)!.tool).toBe("subagent_stop");

		stubForward("worktree_remove", calls);
		await harness.callTool("subagent_ops", { op: "Worktree Remove", target: "../wt" });
		expect(calls.at(-1)!.tool).toBe("worktree_remove");
	});

	it("infers the op when only one op matches the arguments", async () => {
		stubForward("subagent_resume", calls);
		await harness.callTool("subagent_ops", { sessionPath: "/tmp/s.jsonl" });
		expect(calls.at(-1)!.tool).toBe("subagent_resume");

		stubForward("worktree_remove", calls);
		await harness.callTool("subagent_ops", { target: "../wt" });
		expect(calls.at(-1)!.tool).toBe("worktree_remove");

		stubForward("subagent_send", calls);
		await harness.callTool("subagent_ops", { message: "hi" });
		expect(calls.at(-1)!.tool).toBe("subagent_send");

		stubForward("subagents_write_task_models", calls);
		await harness.callTool("subagent_ops", {
			args: { tasks: { coding: ["m"] }, tasksMeta: { generatedAt: "2026-02-06T00:00:00.000Z", method: "registry-only" } },
		});
		expect(calls.at(-1)!.tool).toBe("subagents_write_task_models");

		// about implies help
		const helpResult = await harness.callTool("subagent_ops", { about: "send" });
		expect(helpResult.details.leanHelp).toBe("send");
	});

	it("does not guess when the call is ambiguous", async () => {
		// id matches interrupt/cancel/send/stop
		await expect(harness.callTool("subagent_ops", { id: "sp1" })).rejects.toThrow(
			/\[E_LEAN_OP\].*op/,
		);
		// {} matches list and worktree_list in a parent session
		await expect(harness.callTool("subagent_ops", {})).rejects.toThrow(
			/\[E_LEAN_OP\].*op/,
		);
	});

	it("rejects unknown ops with the available list", async () => {
		await expect(harness.callTool("subagent_ops", { op: "bogus" })).rejects.toThrow(
			/\[E_LEAN_OP\].*bogus.*Available ops: help, list/s,
		);
	});
});

// ---------------------------------------------------------------------------
// subagent (spawn) forwarding and fill-ins
// ---------------------------------------------------------------------------

describe("subagent fill-ins", () => {
	const harness = bootParent();
	const calls: Array<{ tool: string; args: any }> = [];

	beforeAll(() => {
		stubForward("subagent", calls);
	});

	it("forwards calls unchanged when the arguments are already clean", async () => {
		await harness.callTool("subagent", { name: "worker", task: "do it", notify: true });
		expect(calls.at(-1)!.args).toEqual({ name: "worker", task: "do it", notify: true });
	});

	it("accepts a bare branch string for worktree", async () => {
		await harness.callTool("subagent", { name: "worker", task: "t", worktree: "feat/x" });
		expect(calls.at(-1)!.args.worktree).toEqual({ branch: "feat/x" });
	});

	it("drops null-ish worktree values instead of creating a branch named null", async () => {
		for (const wt of [null, "null", "none", "undefined", ""]) {
			await harness.callTool("subagent", { name: "worker", task: "t", worktree: wt });
			const forwarded = calls.at(-1)!.args;
			expect(forwarded).not.toHaveProperty("worktree");
		}
	});

	it("joins array skills/tools into the upstream comma-separated strings", async () => {
		await harness.callTool("subagent", {
			name: "worker",
			task: "t",
			skills: ["a", "b"],
			tools: ["read", "bash"],
		});
		expect(calls.at(-1)!.args.skills).toBe("a,b");
		expect(calls.at(-1)!.args.tools).toBe("read,bash");
	});

	it("lowercases a valid thinking level", async () => {
		await harness.callTool("subagent", { name: "worker", task: "t", thinking: "HIGH" });
		expect(calls.at(-1)!.args.thinking).toBe("high");
	});

	it("drops a redundant op field instead of forwarding it", async () => {
		await harness.callTool("subagent", { op: "spawn", name: "worker", task: "t" });
		expect(calls.at(-1)!.args).toEqual({ name: "worker", task: "t" });
	});

	it("redirects other op values to subagent_ops", async () => {
		await expect(
			harness.callTool("subagent", { op: "cancel", name: "worker", task: "t" }),
		).rejects.toThrow(/\[E_LEAN_OP\].*subagent_ops/);
	});

	it("enforces upstream required fields (carried by the lean schema)", async () => {
		await expect(harness.callTool("subagent", { name: "worker" })).rejects.toThrow(
			/missing required field: task/,
		);
	});
});

// ---------------------------------------------------------------------------
// Tool-list stability
// ---------------------------------------------------------------------------

describe("tool list stability", () => {
	it("never changes names across session_start and blocks setActiveTools", async () => {
		const harness = bootParent();
		const namesBefore = [...harness.tools.keys()];
		await harness.emit("session_start", {}, undefined);
		expect([...harness.tools.keys()]).toEqual(namesBefore);
		expect(harness.setActiveCalls).toBe(0);

		// second session_start (session switch) is equally inert
		await harness.emit("session_start", {}, undefined);
		expect([...harness.tools.keys()]).toEqual(namesBefore);
		expect(harness.setActiveCalls).toBe(0);
	});

	it("the proxy swallows setActiveTools and captures registerTool", () => {
		const harness = new Harness(join(root, "test"));
		const activeBefore = harness.getActiveTools();
		const proxy = makeUpstreamPi(harness as any);

		proxy.setActiveTools(["only-this"]);
		expect(harness.setActiveCalls).toBe(0);
		expect(harness.getActiveTools()).toEqual(activeBefore);

		proxy.registerTool({ name: "proxy-stub", description: "d", parameters: { type: "object" } } as any);
		expect(harness.tools.has("proxy-stub")).toBe(false);
		expect(__capturedToolsForTests()).toContain("proxy-stub");

		__resetLeanStateForTests();
	});
});

// ---------------------------------------------------------------------------
// Model catalog and roster in guidelines
// ---------------------------------------------------------------------------

describe("guidelines carry upstream's catalog verbatim", () => {
	it("keeps the upstream catalog line (upstream scopes it to session models since 3.6.0)", async () => {
		const harness = bootParent();
		await harness.emit("session_start", {}, undefined);
		const guidelines = harness.tools.get("subagent").promptGuidelines as string[];
		const joined = guidelines.join("\n");
		expect(joined).toContain("Authenticated subagent models");
		expect(joined).toContain("none discovered"); // empty model registry in the harness
	});
});

describe("roster rule follows upstream's group-naming guideline", () => {
	it("prints the markdown table when upstream asks for one", async () => {
		const harness = bootParent();
		await harness.emit("session_start", {}, undefined);
		const roster = (harness.tools.get("subagent").promptGuidelines as string[]).find(
			(g) => g.startsWith("Name a new coordinated group"),
		);
		expect(roster).toContain("markdown table");
		expect(roster).toContain("name | agent kind | role | model | worktree");
	});

	it("falls back gracefully when upstream has no roster guideline", () => {
		const roster = leanSubagentGuidelines([
			"Authenticated subagent models (use exact provider/model-id only):\nnone discovered",
		]).find((g) => g.startsWith("Name a new coordinated group"));
		expect(roster).toContain("use those names in prompts, handoffs, and results.");
		expect(roster).not.toContain("print");
	});
});

// ---------------------------------------------------------------------------
// Subagent child session
// ---------------------------------------------------------------------------

describe("child session scenario", () => {
	let harness: Harness;

	beforeAll(() => {
		setEnv({ PI_SUBAGENT_ID: "test-child", PI_DENY_TOOLS: "subagent,subagent_interrupt" });
		__resetLeanStateForTests();
		harness = new Harness(join(root, "test"));
		lean(harness as any);
	});

	afterAll(() => {
		setEnv({ PI_SUBAGENT_ID: undefined, PI_DENY_TOOLS: undefined });
	});

	it("registers only subagent_ops with the reduced op set", () => {
		expect([...harness.tools.keys()]).toEqual(["subagent_ops"]);
		const description = harness.tools.get("subagent_ops").description;
		for (const op of ["help", "list", "cancel", "send", "stop", "resume"]) {
			expect(description).toContain(`${op}:`);
		}
		for (const op of ["interrupt", "worktree_list", "worktree_remove", "write_task_models"]) {
			expect(description).not.toContain(`${op}:`);
		}
	});

	it("still forwards ops and infers the sole zero-arg op", async () => {
		const calls: Array<{ tool: string; args: any }> = [];
		stubForward("subagents_list", calls);
		const result = await harness.callTool("subagent_ops", {});
		expect(result.details.leanOp).toBe("list");
		expect(calls.at(-1)!.args).toEqual({});

		stubForward("subagent_send", calls);
		await harness.callTool("subagent_ops", { op: "send", id: "parent", message: "done" });
		expect(calls.at(-1)!.args).toEqual({ id: "parent", message: "done" });
	});

	it("rejects parent-only ops with a clear message", async () => {
		await expect(
			harness.callTool("subagent_ops", { op: "worktree_list" }),
		).rejects.toThrow(/\[E_LEAN_OP\].*not available in this session/);
	});
});

// ---------------------------------------------------------------------------
// In-process owner guard for upstream's session_shutdown teardown
// ---------------------------------------------------------------------------

describe("in-process owner guard", () => {
	it("a non-owner proxy drops session_shutdown registrations", async () => {
		__resetLeanStateForTests();
		const harness = new Harness(join(root, "test"));
		const proxy = makeUpstreamPi(harness as any, { owner: false });

		let ran = 0;
		proxy.on("session_shutdown", () => {
			ran++;
		});
		await harness.emit("session_shutdown", { reason: "quit" });

		expect(ran).toBe(0);
		__resetLeanStateForTests();
	});

	it("an owner proxy wraps the handler and releases the claim on shutdown", async () => {
		__resetLeanStateForTests();
		const harness = new Harness(join(root, "test"));
		const proxy = makeUpstreamPi(harness as any); // defaults to owner

		let ran = 0;
		proxy.on("session_shutdown", async () => {
			ran++;
		});
		// A preserving reason keeps upstream teardown inert while still
		// exercising the wrapper's claim release.
		await harness.emit("session_shutdown", { reason: "reload" });

		expect(ran).toBe(1);
		__resetLeanStateForTests();
	});

	it("the first leanExtension load owns the process; a second in-process load never tears down", async () => {
		__resetLeanStateForTests();
		setEnv({ PI_SUBAGENT_ID: undefined, PI_DENY_TOOLS: undefined });
		const ownerHarness = new Harness(join(root, "test"));
		const childHarness = new Harness(join(root, "test"));

		lean(ownerHarness as any);
		expect(__upstreamOwnerForTests()).toBe(true);

		lean(childHarness as any);
		expect(__upstreamOwnerForTests()).toBe(true); // still the owner's claim

		// Closing the in-process child must not release the owner's claim:
		// upstream's shutdown registration was dropped for that load.
		await childHarness.emit("session_shutdown", { reason: "quit" });
		expect(__upstreamOwnerForTests()).toBe(true);

		// The owner's own shutdown (preserving reason here to keep upstream's
		// teardown inert) releases the claim for the replacement session.
		await ownerHarness.emit("session_shutdown", { reason: "reload" });
		expect(__upstreamOwnerForTests()).toBe(false);

		__resetLeanStateForTests();
	});
	it("a secondary in-process load must not re-capture upstream or register herdr surface", async () => {
		__resetLeanStateForTests();
		setEnv({ PI_SUBAGENT_ID: undefined, PI_DENY_TOOLS: undefined });
		const ownerHarness = new Harness(join(root, "test"));
		const childHarness = new Harness(join(root, "test"));

		lean(ownerHarness as any);

		// Mark the owner's captured spawn definition so a later re-capture
		// (the stale-ctx bug) would discard the marker.
		const calls: Array<{ tool: string; args: any }> = [];
		stubForward("subagent", calls);

		lean(childHarness as any);

		// The child bind registers no herdr surface at all.
		expect([...childHarness.tools.keys()]).toEqual([]);

		// The owner's captured definitions survive the child bind: a spawn
		// still forwards to the owner-marked definition, not to one
		// re-captured over the child's disposable ctx.
		await ownerHarness.callTool("subagent", { name: "worker", task: "do it" });
		expect(calls.length).toBe(1);

		__resetLeanStateForTests();
	});
});
