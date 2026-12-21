import { describe, expect, it } from "vitest";
import { matchesConditions, validateConditions } from "../conditions";
import { conditionRegistry } from "../registry";
import { buildMockEvent } from "../testing";
import type { TriggerCondition } from "../types";
import {
  GITHUB_COMMAND_EVENT_TYPE,
  GITHUB_COMMAND_MAX_LENGTH,
  buildGitHubCommandCondition,
  getGitHubCommand,
  isGitHubCommandCondition,
  parseGitHubCommand,
} from "./command";

const matches = (command: string, commentBody: string | undefined) =>
  matchesConditions(
    [buildGitHubCommandCondition(command)],
    buildMockEvent("github", { eventType: GITHUB_COMMAND_EVENT_TYPE, commentBody }),
    conditionRegistry
  );

describe("parseGitHubCommand", () => {
  it("accepts slash commands and trims whitespace", () => {
    expect(parseGitHubCommand(" /custom-review ")).toEqual({
      success: true,
      command: "/custom-review",
    });
    expect(parseGitHubCommand("/ci.run:fast_2")).toMatchObject({ success: true });
  });

  it.each(["", "/", "custom-review", "/two words", "//double", "/bad!", "/a b"])(
    "rejects %j",
    (input) => {
      expect(parseGitHubCommand(input).success).toBe(false);
    }
  );

  it("rejects commands over the length limit", () => {
    expect(parseGitHubCommand(`/${"a".repeat(GITHUB_COMMAND_MAX_LENGTH)}`).success).toBe(false);
    expect(parseGitHubCommand(`/${"a".repeat(GITHUB_COMMAND_MAX_LENGTH - 1)}`).success).toBe(true);
  });
});

describe("buildGitHubCommandCondition", () => {
  it("builds a condition the registry accepts for issue comments", () => {
    expect(
      validateConditions(
        [buildGitHubCommandCondition("/custom-review")],
        "github",
        conditionRegistry,
        GITHUB_COMMAND_EVENT_TYPE
      )
    ).toEqual([]);
  });

  it("matches the command at the start of the comment", () => {
    expect(matches("/custom-review", "/custom-review")).toBe(true);
    expect(matches("/custom-review", "/custom-review focus on security")).toBe(true);
    expect(matches("/custom-review", "/custom-review\nplease")).toBe(true);
  });

  it("matches the command at the start of any line", () => {
    expect(matches("/custom-review", "Thanks!\n/custom-review")).toBe(true);
  });

  it("does not match the command mid-sentence", () => {
    expect(matches("/custom-review", "please run /custom-review")).toBe(false);
  });

  it("does not match a longer command that shares the prefix", () => {
    expect(matches("/review", "/reviewer")).toBe(false);
    expect(matches("/review", "/review-all")).toBe(false);
  });

  it("is case sensitive", () => {
    expect(matches("/custom-review", "/Custom-Review")).toBe(false);
  });

  it("treats regex metacharacters in the command literally", () => {
    expect(matches("/ci.run", "/ci.run")).toBe(true);
    expect(matches("/ci.run", "/ciXrun")).toBe(false);
  });

  it("does not match an event without comment text", () => {
    expect(matches("/custom-review", undefined)).toBe(false);
  });
});

describe("getGitHubCommand", () => {
  it("reads back the command of a built condition", () => {
    expect(
      getGitHubCommand(GITHUB_COMMAND_EVENT_TYPE, [
        { type: "actor", operator: "include", value: ["octocat"] },
        buildGitHubCommandCondition("/ci.run:fast"),
      ])
    ).toBe("/ci.run:fast");
  });

  it("is null for other events", () => {
    expect(
      getGitHubCommand("pull_request_review_comment.created", [
        buildGitHubCommandCondition("/custom-review"),
      ])
    ).toBeNull();
    expect(getGitHubCommand(null, [buildGitHubCommandCondition("/custom-review")])).toBeNull();
  });

  it.each<[string, TriggerCondition]>([
    [
      "contains",
      { type: "text_match", operator: "contains", value: { pattern: "/custom-review" } },
    ],
    [
      "other regex",
      { type: "text_match", operator: "regex", value: { pattern: "^/custom-review", flags: "m" } },
    ],
    [
      "different flags",
      {
        type: "text_match",
        operator: "regex",
        value: { pattern: "^/custom-review(?:\\s|$)", flags: "im" },
      },
    ],
    [
      "an invalid command",
      { type: "text_match", operator: "regex", value: { pattern: "^/a b(?:\\s|$)", flags: "m" } },
    ],
  ])("is null for a %s text match that is not a command", (_name, condition) => {
    expect(getGitHubCommand(GITHUB_COMMAND_EVENT_TYPE, [condition])).toBeNull();
    expect(isGitHubCommandCondition(condition)).toBe(false);
  });

  it("recognizes only built conditions", () => {
    expect(isGitHubCommandCondition(buildGitHubCommandCondition("/custom-review"))).toBe(true);
  });
});
