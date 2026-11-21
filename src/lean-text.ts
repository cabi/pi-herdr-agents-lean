/**
 * Lean prompt text and schemas for the two lean tools.
 *
 * Everything here is re-worded from upstream semantics, one statement per
 * rule: no type/enum/count repetition the schema already carries, no caps
 * emphasis, no usage thresholds the user should decide. See MAINTENANCE.md
 * for the per-tool trim table.
 *
 * Dynamic parts (the authenticated model catalog line, the task-preference
 * variant marker) are read from the live upstream guidelines array at build
 * time, so lean and upstream always agree after session_start.
 */

import type { SubagentOp } from "./ops.ts";

// ---------------------------------------------------------------------------
// subagent (spawn)
// ---------------------------------------------------------------------------

export function leanSubagentDescription(): string {
	return [
		"Spawn a sub-agent in a Herdr pane (a background Core terminal when Herdr Core is the configured backend) or an isolated managed worktree when `worktree` is set (legacy Herdr only). Ordinary children suit read-only work and a single sequential writer; parallel independent writers each get a worktree from committed HEAD (uncommitted parent changes not copied), kept for review and inspected with a read-only agent (`cwd` at its path). Fire-and-forget: the result arrives later as a steer message that starts a new turn — end the turn or do other work; don't poll (loops, sleep, tail, status checks) or fabricate results.",
	].join("\n\n");
}

export const LEAN_SUBAGENT_SNIPPET =
	"Spawn a sub-agent in a pane or worktree; async — its result arrives as a new turn";

/**
 * Lean routing guidelines, re-worded from upstream semantics. The model
 * catalog line and the task-shortlist marker are carried over from the live
 * upstream guidelines array — upstream scopes the catalog to the
 * session-enabled models itself (since 3.6.0) — so lean and upstream always
 * agree after session_start.
 */
export function leanSubagentGuidelines(
	upstreamGuidelines: readonly string[] | undefined,
): string[] {
	const guidelines = upstreamGuidelines ?? [];
	const rules = [
		"Coordinate subagent work: give each child one bounded outcome — goal, allowed files, verification, whether to commit — keep dependent writes sequential, parallelize only independent tasks. Children are leaves: no pushing, merging, deploying, or orchestrating further agents unless the task authorizes it; the parent owns integration and verification.",
		"Set both `model` and `thinking` per child: an exact authenticated provider/model-id (never an alias), `task:<category>` to expand configured candidates, or a comma-separated fallback list (worktrees use only the first entry; fallback lists don't combine with worktrees). Match thinking to difficulty: minimal/low for mechanical work, medium for ordinary implementation or review, high+ for architecture, security, hard diagnosis. Without configured model or thinking defaults, omitted fields inherit the parent runtime — a discouraged fallback for orchestrated children.",
		"Ordinary review prefers a different authenticated model family; a same-family reviewer in a fresh standalone session is a last resort — disclose that isolation, and never use it for cross-family verification.",
		rosterRule(guidelines),
	];
	if (guidelines.some((g) => g.includes("task-category shortlists"))) {
		rules.push(
			"Prefer the configured task-category shortlists when choosing child models.",
		);
	}
	const catalog = guidelines.find((g) =>
		g.startsWith("Authenticated subagent model"),
	);
	if (catalog) rules.push(catalog);
	return rules;
}

/**
 * Roster rule, adapted from upstream's own group-naming guideline: the
 * print instruction follows whatever upstream's roster rule asks for
 * (markdown table since 3.6.0; nothing when guidelines.launchRoster is off).
 */
function rosterRule(guidelines: readonly string[]): string {
	const naming =
		"Name a new coordinated group <task>-<role>[-n] (roles such as plan, research, ui, api, build, test, review, browser, security, perf, merge)";
	const upstreamRoster = guidelines.find((g) =>
		g.startsWith("Before launching a new group"),
	);
	if (upstreamRoster?.includes("markdown table")) {
		return `${naming}; after the final launch print a markdown table (columns: name | agent kind | role | model | worktree; one row per child; worktree \`none\` when there is none), then use those names in prompts, handoffs, and results.`;
	}
	if (upstreamRoster) {
		return `${naming}; after the final launch print name | agent kind | role | model | worktree, and use those names in prompts, handoffs, and results.`;
	}
	return `${naming}; use those names in prompts, handoffs, and results.`;
}


/**
 * Lean `subagent` schema: upstream's captured schema with parameter
 * descriptions stripped, the worktree branch-name shorthand added, and a
 * short description kept only where the field name alone is unclear.
 */
export function leanSubagentSchema(upstreamSchema: any): any {
	const stripped = stripParamDescriptions(upstreamSchema);
	const props = stripped.properties;
	if (props?.worktree?.anyOf) {
		props.worktree.anyOf = [
			{ type: "string", minLength: 1 },
			...props.worktree.anyOf,
		];
	}
	if (props?.agent) props.agent.description = "role name (project, global, then role packs)";
	if (props?.skills) props.skills.description = "comma-separated list";
	if (props?.tools) props.tools.description = "comma-separated list";
	if (props?.cwd) props.cwd.description = "start folder; the source repo when worktree is set";
	if (props?.fork) props.fork.description = "true = full-context fork, false = standalone";
	if (props?.persistent)
		props.persistent.description = "specialist kept alive between tasks";
	if (props?.notify)
		props.notify.description =
			"persistent only: the specialist gains caller_notify and can wake the parent between tasks (rate-limited)";
	if (props?.interactive)
		props.interactive.description = "user-driven pane; parent not woken on stall/recovery";
	if (props?.accept) {
		props.accept.description =
			"optional acceptance check for auto-exit, non-persistent children: `run` is a shell command (sh -c; exit 0 passes) the child retries on failure (maxRetries default 1) and the host re-runs in the child's checkout to decide the verdict (timeoutSec default 600; a timeout is verdict error); the delivery carries `Check: <verdict>` (accepted, rejected, error, skipped, none) and reports any repo-relative `paths` files the child changed";
	}
	return stripped;
}

// ---------------------------------------------------------------------------
// subagent_ops (merged tool)
// ---------------------------------------------------------------------------

const OPS_BULLETS: Record<Exclude<SubagentOp, "help">, string> = {
	list: "list subagent role definitions (project overrides global, which overrides package), live persistent specialists, and the supervision mode",
	interrupt: "send Escape to a running subagent's active turn (`id` or `name`); pane, session, and entry stay alive",
	cancel: "cancel a running ordinary subagent (`id` or `name`); one cancelled result is delivered, no retry or recovery; persistent specialists need `stop`",
	send: "deliver one follow-up task (`message`, plus `id` or `name`) to an idle persistent specialist; busy ones reject it and nothing is queued",
	stop: "gracefully stop a persistent specialist after its active task settles",
	resume: "resume a session .jsonl in a new pane or Core terminal (`sessionPath`); fire-and-forget like spawn; a worktree-bound child continues in its existing workspace",
	worktree_list: "inventory of managed worktrees, including cross-session orphans; read-only",
	worktree_remove: "remove one managed worktree by exact path, branch, or workspace id (`target`); branches and commits are kept; dirty work needs `preserve: true` for a WIP commit",
	write_task_models: "atomically replace models.tasks / models.tasksThinking / models.tasksMeta in the durable agent config (categories: coding, review, recon, qa, architecture, docs) after a before/after diff the user must approve in a dialog; parameters go in `args` as a JSON string; see `help` for the full schema",
};

export function leanOpsDescription(available: readonly SubagentOp[]): string {
	const bullets = available
		.filter((op): op is Exclude<SubagentOp, "help"> => op !== "help")
		.map((op) => `- ${op}: ${OPS_BULLETS[op]}`);
	bullets.push("- help: full upstream documentation and parameters for one op (`about`), or a summary of all ops");
	return [
		`Subagent lifecycle ops. Set \`op\` to the operation and pass that operation's parameters flat (\`id\`, \`name\`, \`message\`, \`sessionPath\`, \`autoExit\`, \`target\`, \`preserve\`); write_task_models takes its parameters in \`args\` as a JSON string. The op is inferred when the arguments match exactly one operation.`,
		bullets.join("\n"),
	].join("\n\n");
}

export function leanOpsSnippet(available: readonly SubagentOp[]): string {
	const ops = available.filter((op) => op !== "help");
	return `Subagent ops via \`op\`: ${ops.join(", ")}${ops.length ? ", help" : "help"}`;
}

/**
 * Schema for the merged `subagent_ops` tool: common parameters flat, the
 * op values documented in the description bullets (no enum — a typo or
 * missing op gets a clear error listing the ops at execute time), and
 * write_task_models' parameters carried in `args`.
 */
export function leanOpsSchema(_available: readonly SubagentOp[]): any {
	return {
		type: "object",
		additionalProperties: true,
		properties: {
			op: { type: "string", minLength: 1 },
			about: { type: "string", description: "op name to document (help)" },
			id: { type: "string" },
			name: { type: "string" },
			message: { type: "string" },
			sessionPath: { type: "string" },
			autoExit: { type: "boolean", description: "exit after the resumed response completes" },
			target: { type: "string", minLength: 1 },
			preserve: { type: "boolean" },
			args: {
				description: "write_task_models parameters as a JSON string",
				anyOf: [{ type: "string" }, { type: "object" }],
			},
		},
	};
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

/**
 * Recursively drop `description` fields from a JSON schema, keeping names,
 * types, enums, and constraints. Used on captured upstream schemas.
 */
export function stripParamDescriptions(schema: unknown): any {
	if (Array.isArray(schema)) return schema.map(stripParamDescriptions);
	if (schema && typeof schema === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
			if (key === "description") continue;
			out[key] = stripParamDescriptions(value);
		}
		return out;
	}
	return schema;
}

/** Thinking enum values of the upstream `subagent` schema, for casing fixes. */
export function thinkingEnumOf(upstreamSchema: any): string[] {
	const anyOf = upstreamSchema?.properties?.thinking?.anyOf;
	if (!Array.isArray(anyOf)) return [];
	return anyOf
		.map((sub: any) => sub?.const)
		.filter((value: unknown): value is string => typeof value === "string");
}
