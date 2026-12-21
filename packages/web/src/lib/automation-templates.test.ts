import { describe, expect, it } from "vitest";
import { buildGitHubCommandCondition } from "@open-inspect/shared/triggers";
import { createAutomationFormDraft } from "@/components/automations/automation-form-policy";
import { automationTemplates } from "./automation-templates";

describe("automation templates", () => {
  it("has unique ids", () => {
    const ids = automationTemplates.map((template) => template.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("opens the review-on-command template as a GitHub command with its command filled in", () => {
    const template = automationTemplates.find(({ id }) => id === "review-on-command");
    expect(template).toBeDefined();
    expect(template!.prefill.triggerConfig?.conditions).toEqual([
      buildGitHubCommandCondition("/custom-review"),
      { type: "comment_target", operator: "eq", value: "pull_request" },
    ]);

    const { trigger } = createAutomationFormDraft(template!.prefill);

    expect(trigger).toMatchObject({
      type: "github_event",
      eventType: "issue_comment.created",
      githubCommand: "/custom-review",
      conditions: [{ type: "comment_target", operator: "eq", value: "pull_request" }],
    });
  });
});
