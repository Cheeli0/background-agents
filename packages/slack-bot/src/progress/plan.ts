/**
 * A turn's progress as a Slack plan block: the turn's tool calls grouped into
 * short steps, one task card each. Pure: the same tool calls and outcome
 * always render the same message.
 *
 * https://docs.slack.dev/concepts/agent-design#planning-and-updates
 * https://docs.slack.dev/reference/block-kit/blocks/plan-block
 * https://docs.slack.dev/reference/block-kit/blocks/task-card-block
 */

import type { ToolCallSummary } from "@open-inspect/shared/types/artifacts";

export type TurnOutcome = "working" | "done" | "failed" | "stopped";
export type TaskStatus = "in_progress" | "complete" | "error";

export interface PlanTask {
  title: string;
  status: TaskStatus;
  /** The step's latest action, shown under its title. */
  detail?: string;
  /** How many tool calls the step grouped. */
  calls: number;
}

/**
 * What a session's first turn adds to its plan: a first step for the launch,
 * and the session's notices and link under the plan. Later turns have none.
 */
export interface SessionCard {
  /** The session's page in the web app. */
  sessionUrl?: string;
  /** Short lines shown under the plan, such as a non-default model. */
  notices: string[];
}

/** The first turn's first step, in progress until the session's first tool call. */
export const STARTING_STEP_TITLE = "Starting work";

/** Steps shown; older ones are folded into the first row. Slack allows 50. */
const MAX_TASKS = 12;
const MAX_DETAIL_LENGTH = 150;

const PLAN_TITLES: Record<TurnOutcome, string> = {
  working: "Working on it",
  done: "Finished",
  failed: "Stopped with an error",
  stopped: "Stopped",
};

const STEP_TITLES: Array<[RegExp, string]> = [
  [/^(read|read_file|glob|grep|search_files|list|ls|find)$/, "Exploring the code"],
  [/^(edit|write|edit_file|write_file|multiedit|apply_patch|patch|notebookedit)$/, "Editing files"],
  [/^(bash|shell|execute_command|run_command)$/, "Running commands"],
  [/pull[-_]?request/, "Opening a pull request"],
  [/^(webfetch|websearch|web_fetch|web_search)$/, "Searching the web"],
  [/^(todowrite|todoread|todo_write)$/, "Planning the work"],
  [/^(task|agent)$/, "Delegating to a subagent"],
];

/** The step a tool call belongs to, by tool name. */
export function stepTitle(tool: string): string {
  const key = tool.trim().toLowerCase();
  for (const [pattern, title] of STEP_TITLES) if (pattern.test(key)) return title;
  return `Using ${tool.trim() || "a tool"}`;
}

function clamp(text: string, maxLength: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
}

/** Steps whose calls are never described: a command line can carry a token or a password, and the plan stays in the thread. */
const UNDESCRIBED_STEPS = new Set(["Running commands"]);

function formatDetail(call: ToolCallSummary): string | undefined {
  if (UNDESCRIBED_STEPS.has(stepTitle(call.tool))) return undefined;
  // The shared extractor only describes some tools; "Used X" repeats the step title.
  if (!call.summary || call.summary === `Used ${call.tool}`) return undefined;
  return clamp(call.summary.replace(/\/workspace\/[^/\s]+\//g, ""), MAX_DETAIL_LENGTH);
}

/**
 * Group consecutive tool calls of the same kind into one step. Every step but
 * the last is complete; the last is in progress while the turn works, and
 * complete or an error once it has ended.
 */
export function buildPlanTasks(
  toolCalls: ToolCallSummary[],
  outcome: TurnOutcome,
  starting = false
): PlanTask[] {
  const tasks: PlanTask[] = starting
    ? [{ title: STARTING_STEP_TITLE, status: "complete", calls: 0 }]
    : [];
  for (const call of toolCalls) {
    const title = stepTitle(call.tool);
    const detail = formatDetail(call);
    const last = tasks.at(-1);
    if (last && last.title === title) {
      last.calls += 1;
      if (detail) last.detail = detail;
    } else {
      tasks.push({ title, status: "complete", calls: 1, ...(detail ? { detail } : {}) });
    }
  }
  // A plan needs at least one task.
  if (tasks.length === 0)
    tasks.push({ title: "Reading the request", status: "complete", calls: 0 });
  tasks[tasks.length - 1].status =
    outcome === "working" ? "in_progress" : outcome === "done" ? "complete" : "error";
  if (tasks.length <= MAX_TASKS) return tasks;
  const folded = tasks.length - MAX_TASKS + 1;
  return [
    { title: `${folded} earlier steps`, status: "complete", calls: 0 },
    ...tasks.slice(-(MAX_TASKS - 1)),
  ];
}

function richText(text: string): Record<string, unknown> {
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }],
  };
}

export interface RenderedProgress {
  /** Notification and screen-reader fallback. */
  text: string;
  blocks: Array<Record<string, unknown>>;
}

export function renderProgress(
  toolCalls: ToolCallSummary[],
  outcome: TurnOutcome,
  card?: SessionCard
): RenderedProgress {
  const tasks = buildPlanTasks(toolCalls, outcome, Boolean(card));
  const title = PLAN_TITLES[outcome];
  const blocks: Array<Record<string, unknown>> = [
    {
      type: "plan",
      title,
      tasks: tasks.map((task, index) => ({
        task_id: `step_${index}`,
        title: task.title,
        status: task.status,
        ...(task.detail ? { details: richText(task.detail) } : {}),
      })),
    },
  ];
  // Slack falls back to `text` wherever Block Kit is not rendered, so the
  // notices are said there too.
  const notices = card?.notices ?? [];
  for (const notice of notices) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: notice }] });
  }
  if (card?.sessionUrl) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "View Session" },
          url: card.sessionUrl,
          action_id: "view_session",
        },
      ],
    });
  }
  return {
    text: [`${title}: ${tasks[tasks.length - 1].title}`, ...notices].join("\n"),
    blocks,
  };
}
