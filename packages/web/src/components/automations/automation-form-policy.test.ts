import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitHubCommandCondition } from "@open-inspect/shared/triggers";
import {
  automationToFormValues,
  createAutomationFormDraft,
  evaluateAutomationForm,
  transitionAutomationTriggerType,
  triggerChoiceOf,
} from "./automation-form-policy";

afterEach(() => vi.unstubAllEnvs());

describe("one-shot form policy", () => {
  it("preserves the configured timezone when editing from a different browser timezone", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const originalScheduleOnceAt = Date.parse("2099-01-01T09:00:00Z");
    const draft = createAutomationFormDraft({
      name: "Review",
      instructions: "Review code",
      scheduleOnceAt: originalScheduleOnceAt,
      scheduleTz: "UTC",
    });
    const result = evaluateAutomationForm({
      mode: "edit",
      draft,
      originalTrigger: draft.trigger,
      originalScheduleOnceAt,
      modelAvailability: { status: "available" },
      resolvedModel: draft.agent.model,
      targets: { repositories: [], environmentIds: [] },
    });
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.values.scheduleOnceAt).toBe(originalScheduleOnceAt);
      expect(result.values.scheduleTz).toBe("UTC");
    }
  });

  it("preserves the original absolute instant across a daylight-saving overlap", () => {
    vi.stubEnv("TZ", "America/New_York");
    const originalScheduleOnceAt = Date.parse("2020-11-01T06:30:42.123Z");
    const draft = createAutomationFormDraft({
      name: "Review",
      instructions: "Review code",
      scheduleOnceAt: originalScheduleOnceAt,
    });
    expect(draft.trigger.scheduleOnceAt).toBe("2020-11-01T01:30");
    const result = evaluateAutomationForm({
      mode: "edit",
      draft,
      originalTrigger: draft.trigger,
      originalScheduleOnceAt,
      modelAvailability: { status: "available" },
      resolvedModel: draft.agent.model,
      targets: { repositories: [], environmentIds: [] },
    });
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.values.scheduleOnceAt).toBe(originalScheduleOnceAt);
  });
});

describe("automation time budget", () => {
  const submit = (
    sandboxTimeoutMs: number | null | undefined,
    triggerType = "schedule" as const
  ) => {
    const draft = createAutomationFormDraft({
      name: "Long job",
      instructions: "Run it",
      triggerType,
      sandboxTimeoutMs,
    });
    return evaluateAutomationForm({
      mode: "create",
      draft,
      modelAvailability: { status: "available" },
      resolvedModel: draft.agent.model,
      targets: { repositories: [], environmentIds: [] },
    });
  };

  it("submits the override, and null to inherit", () => {
    expect(submit(1_800_000)).toMatchObject({
      valid: true,
      values: { sandboxTimeoutMs: 1_800_000 },
    });
    expect(submit(null)).toMatchObject({ valid: true, values: { sandboxTimeoutMs: null } });
    expect(submit(undefined)).toMatchObject({ valid: true, values: { sandboxTimeoutMs: null } });
  });

  it("round-trips through an existing automation's form values", () => {
    const values = automationToFormValues({
      sandboxTimeoutMs: 7_200_000,
    } as Parameters<typeof automationToFormValues>[0]);
    expect(createAutomationFormDraft(values).agent.sandboxTimeoutMs).toBe(7_200_000);
  });
});

describe("GitHub command form policy", () => {
  const repositories = [{ repoOwner: "acme", repoName: "web", baseBranch: null }];
  const evaluate = (draft: ReturnType<typeof createAutomationFormDraft>) =>
    evaluateAutomationForm({
      mode: "create",
      draft,
      modelAvailability: { status: "available" },
      resolvedModel: draft.agent.model,
      targets: { repositories, environmentIds: [] },
    });
  const commandDraft = () => {
    const draft = createAutomationFormDraft({ name: "Review", instructions: "Review it" });
    return {
      ...draft,
      trigger: transitionAutomationTriggerType(
        { ...draft.trigger, githubCommand: null },
        "github_command"
      ),
    };
  };

  it("selects the command choice and fixes the event", () => {
    const { trigger } = commandDraft();

    expect(triggerChoiceOf(trigger)).toBe("github_command");
    expect(trigger).toMatchObject({
      type: "github_event",
      eventType: "issue_comment.created",
      githubCommand: "",
      cancelInProgress: false,
      conditions: [{ type: "comment_target", operator: "eq", value: "pull_request" }],
    });
  });

  it("reads the command out of the stored conditions and keeps the rest", () => {
    const actor = { type: "actor" as const, operator: "include" as const, value: ["octocat"] };
    const { trigger } = createAutomationFormDraft({
      triggerType: "github_event",
      eventType: "issue_comment.created",
      triggerConfig: { conditions: [buildGitHubCommandCondition("/custom-review"), actor] },
    });

    expect(trigger.githubCommand).toBe("/custom-review");
    expect(trigger.conditions).toEqual([actor]);
  });

  it("does not read a command from another event or another trigger", () => {
    const conditions = [buildGitHubCommandCondition("/custom-review")];

    for (const initial of [
      { triggerType: "github_event" as const, eventType: "pull_request_review_comment.created" },
      { triggerType: "slack_event" as const, eventType: "message.posted" },
    ]) {
      const { trigger } = createAutomationFormDraft({ ...initial, triggerConfig: { conditions } });
      expect(trigger.githubCommand).toBeNull();
      expect(trigger.conditions).toEqual(conditions);
    }
  });

  it("rejects a draft without a valid command", () => {
    const draft = commandDraft();
    draft.trigger.githubCommand = "review";

    expect(evaluate(draft)).toMatchObject({ valid: false, reason: "invalid-github-command" });
  });

  it("submits the command as the first condition", () => {
    const draft = commandDraft();
    draft.trigger.githubCommand = "/custom-review";
    draft.trigger.conditions = [{ type: "actor", operator: "exclude", value: ["some-bot"] }];

    const result = evaluate(draft);

    expect(result).toMatchObject({
      valid: true,
      values: {
        triggerType: "github_event",
        eventType: "issue_comment.created",
        triggerConfig: {
          conditions: [
            buildGitHubCommandCondition("/custom-review"),
            { type: "actor", operator: "exclude", value: ["some-bot"] },
          ],
        },
      },
    });
  });

  it("leaves command mode when another trigger is chosen", () => {
    const { trigger } = commandDraft();

    expect(transitionAutomationTriggerType(trigger, "github_event")).toMatchObject({
      type: "github_event",
      githubCommand: null,
      conditions: [],
    });
    expect(transitionAutomationTriggerType(trigger, "schedule")).toMatchObject({
      type: "schedule",
      githubCommand: null,
    });
  });
});
