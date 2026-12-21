import { getModelDisplayName } from "@open-inspect/shared/models";
import type { MessageAuthor } from "@open-inspect/shared/types/sandbox-events";
import type { MessageSource } from "@open-inspect/shared/types/sessions";

const SOURCE_LABELS: Record<MessageSource, string> = {
  web: "Web",
  extension: "Extension",
  slack: "Slack",
  linear: "Linear",
  github: "GitHub",
  automation: "Automation",
  agent: "Agent",
  api: "API",
};

export function messageSourceLabel(source: MessageSource): string {
  return SOURCE_LABELS[source];
}

/**
 * Where a message came from and how it runs, beyond the plain case: the channel when it isn't
 * the web, and the model when it isn't the session's. Absent fields add nothing.
 */
export function messageRunDetails(message: { source?: MessageSource; model?: string }): string[] {
  return [
    ...(message.source && message.source !== "web" ? [messageSourceLabel(message.source)] : []),
    ...(message.model ? [getModelDisplayName(message.model)] : []),
  ];
}

/**
 * A queued prompt's attribution: its author when it isn't the viewer, then its run details.
 */
export function queuedPromptAttribution(
  prompt: { author?: MessageAuthor; source?: MessageSource; model?: string },
  currentParticipantId: string | null | undefined
): string[] {
  const author =
    prompt.author && prompt.author.participantId !== currentParticipantId
      ? [prompt.author.name]
      : [];
  return [...author, ...messageRunDetails(prompt)];
}
