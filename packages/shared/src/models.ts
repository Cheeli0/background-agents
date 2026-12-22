/**
 * Centralized model definitions and reasoning configuration.
 *
 * All packages import model-related types and validation from here
 * to ensure consistent behavior across control plane, web UI, and Slack bot.
 */

import type { SubscriptionProviderId } from "./types/provider-accounts";
import { getProviderForModelId, type ModelProviderId } from "./model-providers";

/**
 * Reasoning effort levels supported across providers.
 *
 * - "none": No reasoning (OpenAI only)
 * - "minimal"/"low"/"medium"/"high"/"xhigh": Progressive reasoning depth
 * - "max": Maximum reasoning effort for models that support it
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelReasoningConfig {
  efforts: ReasoningEffort[];
  default: ReasoningEffort | undefined;
}

interface ModelCatalogGroup {
  category: string;
  enabledByDefault: boolean;
  /** Excluded from MODEL_OPTIONS and UI listings unless the noop provider is enabled. */
  hidden?: boolean;
  models: readonly ModelCatalogEntry[];
}

interface ModelCatalogEntry {
  id: `${string}/${string}`;
  name: string;
  description: string;
  default?: true;
  /** Presence qualifies this model for Codex; only differences from reasoning are recorded. */
  codex?: {
    readonly additionalEfforts?: readonly ReasoningEffort[];
    readonly default?: ReasoningEffort;
  };
  reasoning?: {
    readonly efforts: readonly ReasoningEffort[];
    readonly default: ReasoningEffort | undefined;
  };
}

/**
 * Authoritative model metadata, grouped in UI display order.
 */
export const MODEL_CATALOG = [
  {
    category: "Anthropic",
    enabledByDefault: true,
    models: [
      {
        id: "anthropic/claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        description: "Fast and efficient",
        reasoning: { efforts: ["high", "max"], default: "max" },
      },
      {
        id: "anthropic/claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        description: "Latest Haiku, fast and efficient",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "anthropic/claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        description: "Fast and intelligent",
        default: true,
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "anthropic/claude-sonnet-5-6",
        name: "Claude Sonnet 5.6",
        description: "Latest Sonnet, fast and intelligent",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "anthropic/claude-opus-5-5",
        name: "Claude Opus 5.5",
        description: "Long-running agentic coding",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "anthropic/claude-opus-5-6",
        name: "Claude Opus 5.6",
        description: "Latest Opus, long-running agentic coding",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "anthropic/claude-fable-5-1",
        name: "Claude Fable 5.1",
        description: "Demanding reasoning and long-horizon agentic work",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "anthropic/claude-fable-5-2",
        name: "Claude Fable 5.2",
        description: "Latest Fable, demanding reasoning and agentic work",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
    ],
  },
  {
    category: "OpenAI",
    enabledByDefault: true,
    models: [
      {
        id: "openai/gpt-6.1-terra",
        codex: { default: "low" },
        name: "GPT-6.1 Terra",
        description: "Visual reasoning, computer use, and natural writing",
        reasoning: {
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
          default: "medium",
        },
      },
      {
        id: "openai/gpt-6.2-astra",
        codex: { default: "low" },
        name: "GPT-6.2 Astra",
        description: "Most capable model for your hardest projects",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "medium",
        },
      },
      {
        id: "openai/gpt-6.2-sol",
        codex: { default: "low" },
        name: "GPT-6.2 Sol",
        description: "Efficient everyday model for coding and agents",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "medium",
        },
      },
      {
        id: "openai/gpt-6.3-astra",
        codex: { default: "low" },
        name: "GPT-6.3 Astra",
        description: "Flagship reasoning model for complex coding, design, and research",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "medium",
        },
      },
      {
        id: "openai/gpt-6-luna",
        codex: {},
        name: "GPT-6 Luna",
        description: "Efficient model for focused, high-volume tasks",
        reasoning: {
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
          default: "medium",
        },
      },
    ],
  },
  {
    category: "OpenCode Zen",
    enabledByDefault: false,
    models: [
      {
        id: "opencode/kimi-k3",
        name: "Kimi K3",
        description: "Moonshot AI",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/kimi-k3.1-pro",
        name: "Kimi K3.1 Pro",
        description: "Moonshot AI",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/kimi-k3.1-pro-fast",
        name: "Kimi K3.1 Pro Fast",
        description: "Moonshot AI",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      { id: "opencode/minimax-m3", name: "MiniMax M3", description: "MiniMax" },
      {
        id: "opencode/minimax-m3.1-flash",
        name: "MiniMax M3.1 Flash",
        description: "MiniMax",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: undefined,
        },
      },
      {
        id: "opencode/qwen3.8-max",
        name: "Qwen3.8 Max",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["low", "medium", "xhigh"], default: undefined },
      },
      {
        id: "opencode/qwen3.8-flash",
        name: "Qwen3.8 Flash",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["low", "medium", "xhigh"], default: undefined },
      },
      {
        id: "opencode/qwen3.8-omni-flash",
        name: "Qwen3.8 Omni Flash",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["none", "low", "medium", "xhigh"], default: undefined },
      },
      {
        id: "opencode/glm-5.3",
        name: "GLM 5.3",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/glm-5.3-fast",
        name: "GLM 5.3 Fast",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/glm-5.3-flash",
        name: "GLM 5.3 Flash",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        description: "DeepSeek",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/deepseek-v4.1-flash-fast",
        name: "DeepSeek V4.1 Flash Fast",
        description: "DeepSeek",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/deepseek-v4.1-flash-ultra-fast",
        name: "DeepSeek V4.1 Flash Ultra Fast",
        description: "DeepSeek",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode/mistral-large-4",
        name: "Mistral Large 4",
        description: "Mistral AI",
        reasoning: { efforts: ["none", "high"], default: undefined },
      },
      {
        id: "opencode/muse-ember-1.0",
        name: "Muse Ember 1.0",
        description: "Meta",
        reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"], default: undefined },
      },
      {
        id: "opencode/muse-wonder-1.0",
        name: "Muse Wonder",
        description: "Meta",
        reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"], default: undefined },
      },
      {
        id: "opencode/muse-spark-1.3",
        name: "Muse Spark 1.3",
        description: "Meta",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: undefined },
      },
      {
        id: "opencode/gemini-4-neon",
        name: "Gemini 4 Neon",
        description: "Google",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "high" },
      },
      {
        id: "opencode/gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        description: "Google",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "high" },
      },
      {
        id: "opencode/gemini-4-carbon",
        name: "Gemini 4 Carbon",
        description: "Google",
        reasoning: { efforts: ["low", "medium", "high"], default: "high" },
      },
      {
        id: "opencode/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        description: "Google",
        reasoning: { efforts: ["low", "medium", "high"], default: "high" },
      },
      {
        id: "opencode/amazon-ergo-1.0",
        name: "Amazon Ergo 1.0",
        description: "Amazon",
        reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"], default: undefined },
      },
      {
        id: "opencode/hy4",
        name: "Hy4",
        description: "Tencent Hunyuan",
        reasoning: { efforts: ["none", "high"], default: undefined },
      },
      {
        id: "opencode/nemotron-3.5-super-vl",
        name: "Nemotron 3.5 Super VL",
        description: "NVIDIA",
      },
      {
        id: "opencode/muse-spark-1.3-contributor-free",
        name: "Muse Spark 1.3 Contributor Free",
        description: "Meta",
      },
      {
        id: "opencode/big-pickle",
        name: "Big Pickle",
        description: "Reasoning model",
      },
    ],
  },
  {
    // OpenCode Go is a flat-rate subscription over the same Zen credential:
    // one OPENCODE_API_KEY, a separate gateway (zen/go/v1) and its own
    // curated model list.
    category: "OpenCode Go",
    enabledByDefault: false,
    models: [
      {
        id: "opencode-go/grok-4.7",
        name: "Grok 4.7",
        description: "xAI",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: undefined },
      },
      {
        id: "opencode-go/gpt-6-luna",
        name: "GPT-6 Luna",
        description: "OpenAI",
        reasoning: {
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
          default: undefined,
        },
      },
      {
        id: "opencode-go/gpt-5.6-luna",
        name: "GPT 5.6 Luna",
        description: "OpenAI",
        reasoning: {
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
          default: undefined,
        },
      },
      {
        id: "opencode-go/claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        description: "Anthropic",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: undefined,
        },
      },
      {
        id: "opencode-go/glm-5.4",
        name: "GLM 5.4",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode-go/glm-5.3-fast",
        name: "GLM 5.3 Fast",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode-go/glm-5.3-flash",
        name: "GLM 5.3 Flash",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: "high" },
      },
      {
        id: "opencode-go/glm-5.3",
        name: "GLM 5.3",
        description: "Z.ai",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode-go/kimi-k3.1-pro",
        name: "Kimi K3.1 Pro",
        description: "Moonshot AI",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode-go/kimi-k3.1-pro-fast",
        name: "Kimi K3.1 Pro Fast",
        description: "Moonshot AI",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode-go/kimi-k3",
        name: "Kimi K3",
        description: "Moonshot AI",
        reasoning: { efforts: ["max"], default: undefined },
      },
      { id: "opencode-go/longcat-2.5", name: "LongCat 2.5", description: "Meituan" },
      {
        id: "opencode-go/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        description: "DeepSeek",
        reasoning: { efforts: ["low", "high", "max"], default: "high" },
      },
      {
        id: "opencode-go/deepseek-v4.1-flash-fast",
        name: "DeepSeek V4.1 Flash Fast",
        description: "DeepSeek",
        reasoning: { efforts: ["low", "high", "max"], default: undefined },
      },
      {
        id: "opencode-go/deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        description: "DeepSeek",
        reasoning: { efforts: ["high", "max"], default: undefined },
      },
      { id: "opencode-go/mimo-v2.6-pro", name: "MiMo V2.6 Pro", description: "Xiaomi" },
      { id: "opencode-go/mimo-v2.6-flash", name: "MiMo V2.6 Flash", description: "Xiaomi" },
      {
        id: "opencode-go/minimax-m4",
        name: "MiniMax M4",
        description: "MiniMax",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: undefined,
        },
      },
      {
        id: "opencode-go/minimax-m3.1-flash",
        name: "MiniMax M3.1 Flash",
        description: "MiniMax",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: undefined,
        },
      },
      { id: "opencode-go/minimax-m3", name: "MiniMax M3", description: "MiniMax" },
      {
        id: "opencode-go/muse-spark-1.3-contributor",
        name: "Muse Spark 1.3 Contributor",
        description: "Multimodal contributor tier",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "xhigh" },
      },
      {
        id: "opencode-go/qwen4-max",
        name: "Qwen4 Max",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["low", "high", "xhigh"], default: undefined },
      },
      {
        id: "opencode-go/qwen3.8-max",
        name: "Qwen3.8 Max",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["low", "medium", "xhigh"], default: undefined },
      },
      {
        id: "opencode-go/qwen3.8-flash",
        name: "Qwen3.8 Flash",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["low", "medium", "xhigh"], default: undefined },
      },
      {
        id: "opencode-go/qwen3.7-plus",
        name: "Qwen3.7 Plus",
        description: "Alibaba Cloud",
        reasoning: { efforts: ["high", "max"], default: undefined },
      },
      {
        id: "opencode-go/hy4",
        name: "Hy4",
        description: "Tencent Hunyuan",
        reasoning: { efforts: ["none", "high"], default: undefined },
      },
      {
        id: "opencode-go/hy4-flash",
        name: "Hy4 Flash",
        description: "Tencent Hunyuan",
        reasoning: { efforts: ["none", "high"], default: undefined },
      },
      { id: "opencode-go/step-5", name: "Step 5", description: "StepFun" },
    ],
  },
  {
    category: "xAI / SuperGrok",
    enabledByDefault: false,
    models: [
      {
        id: "xai/grok-4.7",
        name: "Grok 4.7",
        description: "Latest Grok for chat, coding, and agentic tools",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "high" },
      },
      {
        id: "xai/grok-build-0.1",
        name: "Grok Build 0.1",
        description: "Coding model for SuperGrok subscribers",
      },
    ],
  },
  {
    category: "Kimi Coding Plan",
    enabledByDefault: false,
    models: [
      {
        id: "kimi-code-plan-global/k3.1-pro",
        name: "Kimi K3.1 Pro",
        description: "Kimi Coding Plan",
      },
      {
        id: "kimi-code-plan-global/k3.1-pro-highspeed",
        name: "Kimi K3.1 Pro Highspeed",
        description: "Kimi Coding Plan",
      },
      {
        id: "kimi-code-plan-global/kimi-for-coding",
        name: "Kimi for Coding",
        description: "Kimi Coding Plan",
      },
      {
        id: "kimi-code-plan-global/kimi-for-coding-highspeed",
        name: "Kimi for Coding Highspeed",
        description: "Kimi Coding Plan",
      },
    ],
  },
  {
    category: "Z.AI Coding Plan",
    enabledByDefault: false,
    models: [
      {
        id: "zai-coding-plan/glm-5.3",
        name: "GLM 5.3",
        description: "Z.AI Coding Plan",
        reasoning: { efforts: ["low", "high", "max"], default: "high" },
      },
      {
        id: "zai-coding-plan/glm-5.3-flash",
        name: "GLM 5.3 Flash",
        description: "Z.AI Coding Plan",
        reasoning: { efforts: ["low", "high", "max"], default: "high" },
      },
      { id: "zai-coding-plan/glm-5.4", name: "GLM 5.4", description: "Z.AI Coding Plan" },
    ],
  },
  {
    category: "DeepSeek",
    enabledByDefault: false,
    models: [
      { id: "deepseek/deepseek-flash", name: "DeepSeek V4.1 Flash", description: "Fast model" },
      { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro", description: "Most capable" },
    ],
  },
  {
    category: "MiniMax Coding Plan",
    enabledByDefault: false,
    models: [
      {
        id: "minimax-coding-plan/MiniMax-M2.7",
        name: "MiniMax M2.7",
        description: "MiniMax Coding Plan",
      },
    ],
  },
  {
    category: "Fireworks AI",
    enabledByDefault: false,
    models: [
      {
        id: "fireworks-ai/kimi-k2p5-turbo",
        name: "Kimi K2.5 Turbo",
        description: "Fireworks AI",
      },
    ],
  },
  {
    category: "Ollama Cloud",
    enabledByDefault: false,
    models: [
      { id: "ollama-cloud/glm-5.1", name: "GLM 5.1", description: "Z.ai" },
      { id: "ollama-cloud/kimi-k2.5", name: "Kimi K2.5", description: "Moonshot AI" },
      { id: "ollama-cloud/minimax-m2.7", name: "MiniMax M2.7", description: "MiniMax" },
    ],
  },
  {
    category: "Google Vertex AI",
    enabledByDefault: false,
    models: [
      // Claude on Vertex: ids carry the "@" version suffix Vertex requires.
      {
        id: "google-vertex/claude-haiku-5-5@default",
        name: "Claude Haiku 5.5",
        description: "Fast and efficient, on Google Vertex AI",
        reasoning: {
          efforts: ["none", "low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/claude-sonnet-5-5@default",
        name: "Claude Sonnet 5.5",
        description: "Balanced and intelligent, on Google Vertex AI",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/claude-sonnet-5-6@default",
        name: "Claude Sonnet 5.6",
        description: "Latest Sonnet, on Google Vertex AI",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/claude-opus-5-5@default",
        name: "Claude Opus 5.5",
        description: "Long-running agentic coding, on Google Vertex AI",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/claude-opus-5-6@default",
        name: "Claude Opus 5.6",
        description: "Latest Opus, on Google Vertex AI",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/claude-fable-5-1@default",
        name: "Claude Fable 5.1",
        description: "Demanding reasoning and long-horizon agentic work, on Google Vertex AI",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/claude-fable-5-2@default",
        name: "Claude Fable 5.2",
        description: "Most capable Claude, on Google Vertex AI",
        reasoning: {
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default: "high",
        },
      },
      {
        id: "google-vertex/gemini-4-carbon",
        name: "Gemini 4 Carbon",
        description: "Most capable Gemini, on Google Vertex AI",
        reasoning: { efforts: ["low", "medium", "high"], default: "high" },
      },
      {
        id: "google-vertex/gemini-4-neon",
        name: "Gemini 4 Neon",
        description: "Balanced Gemini, on Google Vertex AI",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "high" },
      },
      {
        id: "google-vertex/gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        description: "Cheapest Gemini, on Google Vertex AI",
        reasoning: { efforts: ["low", "medium", "high", "xhigh"], default: "medium" },
      },
      {
        id: "google-vertex/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        description: "Previous-generation fast Gemini, on Google Vertex AI",
        reasoning: { efforts: ["low", "medium", "high"], default: "high" },
      },
    ],
  },
  {
    category: "Amazon Bedrock",
    enabledByDefault: false,
    models: [
      // Ergo always reasons, so it has no "none" effort. Ids carry the ":" version suffix Bedrock
      // uses; Nova Pro and Nova Micro have no global inference profile, so they use in-region ids.
      {
        id: "amazon-bedrock/global.amazon.ergo-1.0",
        name: "Amazon Ergo 1.0",
        description: "Amazon's reasoning model, on Amazon Bedrock",
        reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"], default: "high" },
      },
      {
        id: "amazon-bedrock/global.amazon.nova-2-lite-v1:0",
        name: "Amazon Nova 2 Lite",
        description: "Fast and affordable, on Amazon Bedrock",
        reasoning: { efforts: ["none", "low", "medium", "high"], default: "medium" },
      },
      {
        id: "amazon-bedrock/amazon.nova-pro-v1:0",
        name: "Amazon Nova Pro",
        description: "Balanced multimodal model, on Amazon Bedrock",
      },
      {
        id: "amazon-bedrock/amazon.nova-micro-v1:0",
        name: "Amazon Nova Micro",
        description: "Lowest latency and cost, on Amazon Bedrock",
      },
    ],
  },
  {
    category: "Test",
    enabledByDefault: false,
    hidden: true,
    models: [
      { id: "noop/default", name: "Noop", description: "Test model" },
      {
        id: "noop/reasoning",
        name: "Noop Reasoning",
        description: "Test model with reasoning efforts",
        reasoning: { efforts: ["low", "high"], default: "low" },
      },
      {
        id: "noop/codex",
        name: "Noop Codex",
        description: "Test model eligible for Codex",
        codex: {},
        reasoning: { efforts: ["low", "high"], default: "low" },
      },
    ],
  },
] as const satisfies readonly ModelCatalogGroup[];

export type ValidModel = (typeof MODEL_CATALOG)[number]["models"][number]["id"];

type CatalogModel = (typeof MODEL_CATALOG)[number]["models"][number];
const MODEL_DEFINITIONS: readonly CatalogModel[] = MODEL_CATALOG.flatMap((group) => [
  ...group.models,
]);

/** Provider of every catalog model, derived from the ID prefix. */
const MODEL_PROVIDER_BY_ID = new Map<string, ModelProviderId>(
  MODEL_DEFINITIONS.map((model) => {
    const provider = getProviderForModelId(model.id);
    if (!provider) throw new Error(`Model ${model.id} has no matching model provider`);
    return [model.id, provider.id];
  })
);

/** Catalog provider for a canonical model ID, or undefined if the model is not in the catalog. */
export function getModelProviderId(modelId: string): ModelProviderId | undefined {
  return MODEL_PROVIDER_BY_ID.get(normalizeModelId(modelId));
}

/** Valid model names supported by the system, in UI display order. */
export const VALID_MODELS: ValidModel[] = MODEL_DEFINITIONS.map((model) => model.id);

/** Default model to use when none is specified or valid. */
const defaultModels = MODEL_DEFINITIONS.filter((model) => "default" in model && model.default);
if (defaultModels.length !== 1) {
  throw new Error("MODEL_CATALOG must define exactly one model with `default: true`");
}
export const DEFAULT_MODEL: ValidModel = defaultModels[0].id;

/** Per-model reasoning configuration. Models omitted do not support reasoning controls. */
export const MODEL_REASONING_CONFIG: Partial<Record<ValidModel, ModelReasoningConfig>> =
  Object.fromEntries(
    MODEL_CATALOG.flatMap((group) =>
      group.models.flatMap((model) =>
        "reasoning" in model
          ? [
              [
                model.id,
                { efforts: [...model.reasoning.efforts], default: model.reasoning.default },
              ],
            ]
          : []
      )
    )
  );

export interface ModelDisplayInfo {
  id: ValidModel;
  /** Optional so hand-built fixtures stay valid; always set on catalog-derived options. */
  provider?: ModelProviderId;
  name: string;
  description: string;
}

export interface ModelCategory {
  category: string;
  models: ModelDisplayInfo[];
}

/**
 * Whether the hidden noop test provider is enabled. A pure function of the env
 * it is given: shared runs in Workers, Next.js and Node, so nothing here reads
 * process.env at module load. Callers pass their own env (Worker bindings,
 * process.env). Enabled by ENABLE_NOOP_PROVIDER=true or NODE_ENV=test.
 */
export function isNoopProviderEnabled(env?: {
  ENABLE_NOOP_PROVIDER?: string;
  NODE_ENV?: string;
}): boolean {
  return env?.ENABLE_NOOP_PROVIDER === "true" || env?.NODE_ENV === "test";
}

/**
 * Model options grouped by provider for UI dropdowns. Hidden groups (the noop
 * test provider) are omitted unless `includeHidden` is set; pass
 * `isNoopProviderEnabled(env)` for it.
 */
export function getModelOptions(options: { includeHidden?: boolean } = {}): ModelCategory[] {
  return MODEL_CATALOG.filter(
    (group) => options.includeHidden || !("hidden" in group && group.hidden)
  ).map((group) => ({
    category: group.category,
    models: group.models.map(({ id, name, description }) => ({
      id,
      name,
      description,
      provider: MODEL_PROVIDER_BY_ID.get(id) as ModelProviderId,
    })),
  }));
}

/** Model options grouped by provider, excluding hidden test groups. */
export const MODEL_OPTIONS: ModelCategory[] = getModelOptions();

/** Noop test models, for tests that should not depend on real model IDs. */
export const TEST_MODELS = {
  default: "noop/default",
  reasoning: "noop/reasoning",
  codex: "noop/codex",
} as const satisfies Record<string, ValidModel>;

const MODEL_DISPLAY_NAMES = new Map<string, string>(
  MODEL_CATALOG.flatMap((group) => group.models.map((model) => [model.id, model.name]))
);

/**
 * Catalog display name for a model ID, falling back to the ID itself for
 * models that are no longer in the catalog.
 *
 * @example
 * getModelDisplayName("anthropic/claude-sonnet-5-5") // "Claude Sonnet 5.5"
 */
export function getModelDisplayName(modelId: string): string {
  return MODEL_DISPLAY_NAMES.get(normalizeModelId(modelId)) ?? modelId;
}

/**
 * Models enabled by default when no preferences are stored.
 * Excludes opt-in providers which must be enabled via settings.
 */
export const DEFAULT_ENABLED_MODELS: ValidModel[] = MODEL_CATALOG.filter(
  (group) => group.enabledByDefault
).flatMap((group) => group.models.map((model) => model.id));

// === Normalization ===

/**
 * Normalize a model ID to canonical "provider/model" format.
 * Adds "anthropic/" prefix to bare Claude model names and "openai/" prefix
 * to bare GPT model names for backward compat with existing data in D1,
 * SQLite, and Slack KV.
 */
export function normalizeModelId(modelId: string): string {
  if (modelId.includes("/")) return modelId;
  if (modelId.startsWith("claude-")) return `anthropic/${modelId}`;
  if (modelId.startsWith("gpt-")) return `openai/${modelId}`;
  return modelId;
}

// === Validation helpers ===

/**
 * Check if a model name is valid.
 * Accepts both prefixed ("anthropic/claude-haiku-5-5") and bare ("claude-haiku-5-5") formats.
 */
export function isValidModel(model: string): model is ValidModel {
  return VALID_MODELS.includes(normalizeModelId(model) as ValidModel);
}

/**
 * A model selection that is not in the catalog, usually one that was retired.
 * Retired models are never swapped for a successor: the caller surfaces this so
 * the user picks a supported model.
 */
export class UnsupportedModelError extends Error {
  constructor(readonly model: string) {
    super(`Model "${model}" is no longer supported. Choose a supported model.`);
    this.name = "UnsupportedModelError";
  }
}

/** Canonical ID for a supported model, or undefined when none is given or it is unsupported. */
export function getValidModel(model: string | undefined | null): ValidModel | undefined {
  return model && isValidModel(model) ? (normalizeModelId(model) as ValidModel) : undefined;
}

/** Normalize a list to unique, canonical model IDs that exist in the current catalog. */
export function normalizeValidModels(modelIds: readonly string[]): ValidModel[] {
  const validModels = new Set<ValidModel>();
  for (const modelId of modelIds) {
    const normalized = normalizeModelId(modelId);
    if (isValidModel(normalized)) validModels.add(normalized);
  }
  return [...validModels];
}

export interface ModelPreferenceChange {
  modelId: ValidModel;
  enabled: boolean;
}

/** Apply ordered set-membership changes while preserving the order of existing models. */
export function applyModelPreferenceChanges(
  enabledModels: readonly ValidModel[],
  changes: readonly ModelPreferenceChange[]
): ValidModel[] {
  const next = new Set(enabledModels);
  for (const { modelId, enabled } of changes) {
    if (enabled) {
      next.add(modelId);
    } else {
      next.delete(modelId);
    }
  }
  return [...next];
}

/**
 * Resolve a desired model against the enabled catalog for display and effort
 * validation. Launch paths reject unsupported models before reaching here.
 */
export function resolveEnabledModel(options: {
  model?: string | null;
  enabledModels?: readonly string[];
  fallbackModel?: string | null;
}): ValidModel {
  const fallback = getValidModel(options.fallbackModel) ?? DEFAULT_MODEL;
  const desired = getValidModel(options.model) ?? fallback;
  if (!options.enabledModels) return desired;

  const enabledModels = normalizeValidModels(options.enabledModels);
  const enabled = new Set(enabledModels);
  if (enabled.has(desired)) return desired;
  if (enabled.has(fallback)) return fallback;
  return enabledModels[0] ?? fallback;
}

/**
 * Check if a model supports reasoning controls.
 */
export function supportsReasoning(model: string): boolean {
  return getReasoningConfig(model) !== undefined;
}

/**
 * Get reasoning configuration for a model, or undefined if not supported.
 */
export function getReasoningConfig(model: string): ModelReasoningConfig | undefined {
  const normalized = normalizeModelId(model);
  if (!isValidModel(normalized)) return undefined;
  return MODEL_REASONING_CONFIG[normalized as ValidModel];
}

/** Codex compatibility derives from the existing catalog, never a separate model list. */
export function getCodexReasoningConfig(model: string): ModelReasoningConfig | undefined {
  const normalized = normalizeModelId(model);
  const entry: ModelCatalogEntry | undefined = MODEL_DEFINITIONS.find(
    (candidate) => candidate.id === normalized
  );
  if (!entry?.codex || !entry.reasoning) return undefined;
  // Native Codex does not expose the API's no-reasoning mode.
  return {
    efforts: [
      ...new Set([
        ...entry.reasoning.efforts.filter((effort) => effort !== "none"),
        ...(entry.codex.additionalEfforts ?? []),
      ]),
    ],
    default: entry.codex.default ?? entry.reasoning.default,
  };
}

/**
 * Get the default reasoning effort for a model, or undefined if not supported.
 */
export function getDefaultReasoningEffort(model: string): ReasoningEffort | undefined {
  return getReasoningConfig(model)?.default;
}

/**
 * Check if a reasoning effort is valid for a given model.
 */
export function isValidReasoningEffort(model: string, effort: string): boolean {
  const config = getReasoningConfig(model);
  if (!config) return false;
  return config.efforts.includes(effort as ReasoningEffort);
}

/**
 * Extract provider and model from a model ID.
 *
 * Normalizes bare Claude model names first, then splits on "/".
 *
 * @example
 * extractProviderAndModel("anthropic/claude-haiku-5-5") // { provider: "anthropic", model: "claude-haiku-5-5" }
 * extractProviderAndModel("claude-haiku-5-5") // { provider: "anthropic", model: "claude-haiku-5-5" }
 * extractProviderAndModel("openai/gpt-6.2-sol") // { provider: "openai", model: "gpt-6.2-sol" }
 */
export function extractProviderAndModel(modelId: string): { provider: string; model: string } {
  const normalized = normalizeModelId(modelId);
  if (normalized.includes("/")) {
    const [provider, ...modelParts] = normalized.split("/");
    return { provider, model: modelParts.join("/") };
  }
  // Fallback for truly unknown models
  return { provider: "anthropic", model: normalized };
}

/**
 * Resolve the subscription billing provider for a canonical catalog model.
 * Unlike general model compatibility helpers, this rejects legacy bare IDs,
 * malformed routes, and models absent from the current catalog.
 */
export function getSubscriptionProviderForModel(modelId: string): SubscriptionProviderId | null {
  if (!VALID_MODELS.includes(modelId as ValidModel)) {
    throw new Error(`Invalid canonical model ID: ${modelId}`);
  }

  const provider = getProviderForModelId(modelId);
  return provider && "subscription" in provider ? (provider.id as SubscriptionProviderId) : null;
}

/**
 * Get the canonical ID for a model selection, or the default when none is given.
 * Accepts both prefixed and bare formats. Throws UnsupportedModelError for a
 * model that is not in the catalog rather than silently using another one.
 */
export function getValidModelOrDefault(model: string | undefined | null): ValidModel {
  if (!model) return DEFAULT_MODEL;
  const valid = getValidModel(model);
  if (!valid) throw new UnsupportedModelError(model);
  return valid;
}
