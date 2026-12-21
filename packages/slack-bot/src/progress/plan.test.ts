import { describe, expect, it } from "vitest";
import { buildPlanTasks, renderProgress, stepTitle } from "./plan";

const call = (tool: string, summary = `Used ${tool}`) => ({ tool, summary });

describe("stepTitle", () => {
  it.each([
    ["read", "Exploring the code"],
    ["Grep", "Exploring the code"],
    ["edit", "Editing files"],
    ["Write", "Editing files"],
    ["bash", "Running commands"],
    ["create-pull-request", "Opening a pull request"],
    ["webfetch", "Searching the web"],
    ["todowrite", "Planning the work"],
    ["task", "Delegating to a subagent"],
    ["linear_get_issue", "Using linear_get_issue"],
  ])("names %s as %s", (tool, title) => {
    expect(stepTitle(tool)).toBe(title);
  });
});

describe("buildPlanTasks", () => {
  it("groups consecutive calls of one kind and keeps the latest detail", () => {
    const tasks = buildPlanTasks(
      [
        call("read", "Read /workspace/app/src/a.ts"),
        call("grep", 'Searched for "login"'),
        call("edit", "Edited src/a.ts"),
        call("bash", "Ran: npm test"),
      ],
      "working"
    );
    expect(tasks).toEqual([
      {
        title: "Exploring the code",
        status: "complete",
        calls: 2,
        detail: 'Searched for "login"',
      },
      { title: "Editing files", status: "complete", calls: 1, detail: "Edited src/a.ts" },
      // Command lines can carry secrets, so they are never shown.
      { title: "Running commands", status: "in_progress", calls: 1 },
    ]);
  });

  it("drops the workspace prefix and the generic summary", () => {
    const [read, other] = buildPlanTasks(
      [call("read", "Read /workspace/app/src/a.ts"), call("mcp_tool")],
      "done"
    );
    expect(read.detail).toBe("Read src/a.ts");
    expect(other.detail).toBeUndefined();
  });

  it.each([
    ["done", "complete"],
    ["failed", "error"],
    ["stopped", "error"],
  ] as const)("marks the last step of a %s turn as %s", (outcome, status) => {
    const tasks = buildPlanTasks([call("read"), call("edit")], outcome);
    expect(tasks.map((task) => task.status)).toEqual(["complete", status]);
  });

  it("always has a task, even before any tool call", () => {
    expect(buildPlanTasks([], "working")).toEqual([
      { title: "Reading the request", status: "in_progress", calls: 0 },
    ]);
  });

  it("folds older steps into the first row past the cap", () => {
    const calls = Array.from({ length: 30 }, (_, i) => call(i % 2 ? "read" : "edit"));
    const tasks = buildPlanTasks(calls, "working");
    expect(tasks).toHaveLength(12);
    expect(tasks[0]).toEqual({ title: "19 earlier steps", status: "complete", calls: 0 });
    expect(tasks.at(-1)?.status).toBe("in_progress");
  });
});

describe("renderProgress", () => {
  it("renders one plan block of task cards", () => {
    const rendered = renderProgress([call("read", "Read src/a.ts"), call("bash")], "working");
    expect(rendered.text).toBe("Working on it: Running commands");
    expect(rendered.blocks).toEqual([
      {
        type: "plan",
        title: "Working on it",
        tasks: [
          {
            task_id: "step_0",
            title: "Exploring the code",
            status: "complete",
            details: {
              type: "rich_text",
              elements: [
                { type: "rich_text_section", elements: [{ type: "text", text: "Read src/a.ts" }] },
              ],
            },
          },
          { task_id: "step_1", title: "Running commands", status: "in_progress" },
        ],
      },
    ]);
  });

  it.each([
    ["done", "Finished"],
    ["failed", "Stopped with an error"],
    ["stopped", "Stopped"],
  ] as const)("titles a %s turn %s", (outcome, title) => {
    expect(renderProgress([call("read")], outcome).blocks[0]).toMatchObject({ title });
  });
});

describe("renderProgress with a session card", () => {
  const card = {
    sessionUrl: "https://app.test/session/session-1",
    notices: ["Session defaults: Claude Haiku 4.5"],
  };
  const statuses = (rendered: ReturnType<typeof renderProgress>) =>
    (rendered.blocks[0] as { tasks: Array<{ title: string; status: string }> }).tasks.map(
      (task) => [task.title, task.status]
    );

  it("starts with the Starting work step in progress, the notices and the link under the plan", () => {
    const rendered = renderProgress([], "working", card);
    expect(rendered.text).toBe("Working on it: Starting work\nSession defaults: Claude Haiku 4.5");
    expect(statuses(rendered)).toEqual([["Starting work", "in_progress"]]);
    expect(rendered.blocks.slice(1)).toEqual([
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "Session defaults: Claude Haiku 4.5" }],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "View Session" },
            url: "https://app.test/session/session-1",
            action_id: "view_session",
          },
        ],
      },
    ]);
  });

  it("completes Starting work on the first tool call", () => {
    expect(statuses(renderProgress([call("read")], "working", card))).toEqual([
      ["Starting work", "complete"],
      ["Exploring the code", "in_progress"],
    ]);
  });

  it("keeps the card once the turn has ended, even without tool calls", () => {
    const rendered = renderProgress([], "done", card);
    expect(rendered.blocks[0]).toMatchObject({ title: "Finished" });
    expect(statuses(rendered)).toEqual([["Starting work", "complete"]]);
    expect(rendered.blocks.at(-1)).toMatchObject({ type: "actions" });
  });

  it("shows no link without a web app URL", () => {
    const rendered = renderProgress([], "working", { notices: [] });
    expect(rendered.blocks).toHaveLength(1);
    expect(rendered.text).toBe("Working on it: Starting work");
  });
});
