import { describe, expect, it } from "vitest";
import { TEST_MODELS, type ValidModel } from "@open-inspect/shared/models";
import {
  normalizeModelSelection,
  resolveInlinePromptOptions,
  sessionLaunchPlanSchema,
} from "./inline-flags";

const noop = { id: "noop", apiKey: true, subscription: false } as const;
const claudeSubscription = { id: "anthropic", apiKey: false, subscription: true } as const;

describe("resolveInlinePromptOptions", () => {
  const defaults = { model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" };
  const enabledModels = [
    "anthropic/claude-sonnet-5-5",
    "openai/gpt-6.2-sol",
  ] satisfies ValidModel[];
  const sessionDefaults = {
    model: "anthropic/claude-sonnet-5-5",
    reasoningEffort: "high",
  };

  it("resolves combined overrides against the inline model", () => {
    expect(
      resolveInlinePromptOptions(
        { model: "openai/gpt-6.2-sol", reasoningEffort: "xhigh" },
        defaults,
        enabledModels
      )
    ).toEqual({
      ok: true,
      turnPlan: {
        sessionDefaults,
        promptOverrides: { model: "openai/gpt-6.2-sol", reasoningEffort: "xhigh" },
        effective: { model: "openai/gpt-6.2-sol", reasoningEffort: "xhigh" },
      },
    });
  });

  it("normalizes bare model ids and preserves a compatible default effort", () => {
    expect(resolveInlinePromptOptions({ model: "gpt-6.2-sol" }, defaults, enabledModels)).toEqual({
      ok: true,
      turnPlan: {
        sessionDefaults,
        promptOverrides: { model: "openai/gpt-6.2-sol", reasoningEffort: "high" },
        effective: { model: "openai/gpt-6.2-sol", reasoningEffort: "high" },
      },
    });
  });

  it("keeps a disabled session model when applying a reasoning override", () => {
    expect(
      resolveInlinePromptOptions(
        { reasoningEffort: "high" },
        { model: "openai/gpt-6.2-sol", reasoningEffort: "xhigh" },
        ["anthropic/claude-sonnet-5-5"]
      )
    ).toEqual({
      ok: true,
      turnPlan: {
        sessionDefaults: { model: "openai/gpt-6.2-sol", reasoningEffort: "xhigh" },
        promptOverrides: { reasoningEffort: "high" },
        effective: { model: "openai/gpt-6.2-sol", reasoningEffort: "high" },
      },
    });
  });

  it("rejects disabled models and incompatible reasoning", () => {
    expect(
      resolveInlinePromptOptions({ model: "openai/gpt-6.2-astra" }, defaults, enabledModels)
    ).toEqual({ ok: false, error: 'Model "openai/gpt-6.2-astra" is not enabled.' });
    expect(resolveInlinePromptOptions({ reasoningEffort: "max" }, defaults, enabledModels)).toEqual(
      {
        ok: true,
        turnPlan: {
          sessionDefaults,
          promptOverrides: { reasoningEffort: "max" },
          effective: { model: "anthropic/claude-sonnet-5-5", reasoningEffort: "max" },
        },
      }
    );
    expect(
      resolveInlinePromptOptions(
        { model: "openai/gpt-6.2-sol", reasoningEffort: "none" },
        defaults,
        enabledModels
      )
    ).toEqual({
      ok: false,
      error:
        'Reasoning effort "none" is not valid for "openai/gpt-6.2-sol". Supported values: low, medium, high, xhigh, max.',
    });
  });

  it("refuses overrides on a retired session or App Home model", () => {
    for (const options of [{}, { reasoningEffort: "high" }, { model: "openai/gpt-6.2-sol" }]) {
      expect(
        resolveInlinePromptOptions(
          options,
          { model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" },
          enabledModels
        )
      ).toEqual({
        ok: false,
        error: `Model "anthropic/claude-sonnet-4-6" is no longer supported. Choose a supported model. Start a new thread, or choose another model in the Slack app's Home tab.`,
      });
    }
  });

  it("refuses a !model whose provider is not connected instead of swapping it", () => {
    const result = resolveInlinePromptOptions(
      { model: "openai/gpt-6.2-sol" },
      { model: TEST_MODELS.default },
      [TEST_MODELS.default, "openai/gpt-6.2-sol"],
      { providerConnections: [noop], harness: "opencode" }
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(
      'Model "openai/gpt-6.2-sol" needs OpenAI, which is not connected.'
    );
  });

  it("accepts a !model from a connected provider", () => {
    expect(
      resolveInlinePromptOptions(
        { model: TEST_MODELS.reasoning },
        { model: TEST_MODELS.default },
        [TEST_MODELS.default, TEST_MODELS.reasoning],
        { providerConnections: [noop], harness: "opencode" }
      )
    ).toMatchObject({ ok: true, turnPlan: { effective: { model: TEST_MODELS.reasoning } } });
  });

  it.each([
    ["OpenCode", "opencode", false],
    ["Claude Agent", "claude", true],
    ["an unknown harness", undefined, true],
  ] as const)(
    "with only a Claude subscription, a !model Anthropic request on %s: accepted %s",
    (_label, harness, accepted) => {
      const result = resolveInlinePromptOptions(
        { model: "anthropic/claude-haiku-4-5" },
        { model: TEST_MODELS.default },
        [TEST_MODELS.default, "anthropic/claude-haiku-4-5"],
        { providerConnections: [noop, claudeSubscription], harness }
      );
      expect(result.ok).toBe(accepted);
      if (!accepted) {
        expect(!result.ok && result.error).toContain(
          "the OpenCode harness cannot use the connected Anthropic subscription"
        );
      }
    }
  );
  it("escapes Slack control tokens in validation errors", () => {
    expect(resolveInlinePromptOptions({ model: "<!channel>" }, defaults, enabledModels)).toEqual({
      ok: false,
      error: 'Unknown model "&lt;!channel&gt;".',
    });
    expect(
      resolveInlinePromptOptions({ reasoningEffort: "<@U123>" }, defaults, enabledModels)
    ).toEqual({
      ok: false,
      error:
        'Reasoning effort "&lt;@U123&gt;" is not valid for "anthropic/claude-sonnet-5-5". Supported values: low, medium, high, xhigh, max.',
    });
  });
});

describe("normalizeModelSelection", () => {
  it("parses valid stored reasoning efforts and falls back for malformed values", () => {
    expect(
      normalizeModelSelection({ model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" })
    ).toEqual({ model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" });
    expect(
      normalizeModelSelection({ model: "anthropic/claude-sonnet-5-5", reasoningEffort: "ultra" })
    ).toEqual({ model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" });
  });
});

describe("sessionLaunchPlanSchema", () => {
  it("drops an opening-prompt override saved before overrides were removed", () => {
    expect(
      sessionLaunchPlanSchema.parse({
        sessionDefaults: { model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" },
        promptOverrides: { model: "openai/gpt-6.2-sol" },
      })
    ).toEqual({
      sessionDefaults: { model: "anthropic/claude-sonnet-5-5", reasoningEffort: "high" },
    });
  });
});
