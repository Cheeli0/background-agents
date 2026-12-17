/**
 * Trigger-based automation system — barrel exports.
 */

// Core types
export type {
  AutomationEventSource,
  AutomationEvent,
  GitHubAutomationEvent,
  GitHubCommentTarget,
  GitHubPullRequestEventFacts,
  LinearAutomationEvent,
  SentryAutomationEvent,
  WebhookAutomationEvent,
  SlackAutomationEvent,
  TriggerSourceDefinition,
  AutomationTriggerType,
  ConditionConfigMap,
  ConditionType,
  TriggerCondition,
  JsonPathFilter,
  TextMatchValue,
  TriggerConfig,
} from "./types";
export {
  TRIGGER_TYPE_TO_SOURCE,
  WEBHOOK_SESSION_KEY_MAX_LENGTH,
  automationTriggerTypeSchema,
  automationEventSchema,
  githubAutomationEventSchema,
  githubCommentTargetSchema,
  linearAutomationEventSchema,
  sentryAutomationEventSchema,
  webhookAutomationEventSchema,
  webhookSessionKeySchema,
  slackAutomationEventSchema,
  triggerConfigSchema,
} from "./types";

// Condition system
export type { ConditionHandler, ConditionRegistry } from "./conditions";
export {
  dedupeConditionsBySemanticKey,
  getConditionSemanticKey,
  isGitHubConditionCompatible,
  matchesConditions,
  validateConditions,
  validateTriggerConditions,
} from "./conditions";

// Registry
export { conditionRegistry, triggerSources } from "./registry";

// Shared text matching
export { REGEX_PATTERN_MAX_LENGTH, ALLOWED_REGEX_FLAGS, textMatches } from "./text-match";

// Glob utility
export { matchGlob } from "./glob";

// GitHub source module
export {
  githubSource,
  githubConditions,
  normalizeGitHubEvent,
  GITHUB_COMMAND_EVENT_TYPE,
  GITHUB_COMMAND_MAX_LENGTH,
  GITHUB_COMMENT_TEXT_MAX_LENGTH,
  buildGitHubCommandCondition,
  getGitHubCommand,
  isGitHubCommandCondition,
  parseGitHubCommand,
  DEFAULT_GITHUB_CONCLUSION,
  CHECK_SUITE_CONCLUSIONS,
  WORKFLOW_RUN_CONCLUSIONS,
  getGitHubConclusionOptions,
  GITHUB_WEBHOOK_EVENT_CATALOG,
  getGitHubEventConditionTypes,
  isGitHubConditionSupported,
  GITHUB_COMMIT_STATUS_EVENT_TYPES,
  githubEventSupportsCommitStatus,
} from "./github";

export type { GitHubCommandParseResult } from "./github";

// Sentry source module
export {
  sentrySource,
  sentryConditions,
  normalizeSentryEvent,
  buildSentryContextBlock,
  buildSentryIssueWebhookContextBlock,
  buildSentryMetricContextBlock,
  verifySentrySignature,
} from "./sentry";
export type {
  SentryIssueAlertPayload,
  SentryIssueWebhookPayload,
  SentryMetricAlertPayload,
} from "./sentry";

// Webhook source module
export {
  webhookSource,
  webhookConditions,
  normalizeWebhookEvent,
  resolveJsonPath,
  evaluateJsonPathFilter,
  buildWebhookContextBlock,
} from "./webhook";
export type { WebhookDeliveryOptions } from "./webhook";

// Slack source module
export {
  slackSource,
  hasValidSlackChannelCondition,
  hasSlackActorIncludeList,
  normalizeSlackChannelConditions,
  parseSlackChannelCondition,
  normalizeSlackEvent,
  buildSlackContextBlock,
  slackChannelLabel,
  SLACK_TEXT_MAX_LENGTH,
} from "./slack";
export type {
  SlackMessageAuthor,
  SlackMessageInput,
  SlackChannelMeta,
  SlackChannelConditionParseResult,
} from "./slack";
