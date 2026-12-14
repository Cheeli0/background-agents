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
