"use client";

import { ClockIcon, XIcon } from "@/components/ui/icons";
import type { PromptQueueItem } from "@open-inspect/shared/types/server-messages";
import type { SessionCapabilities } from "@/lib/session-capabilities";
import { queuedPromptAttribution } from "@/lib/message-attribution";

export function QueuedPromptStack({
  promptQueue,
  cancellingPromptIds,
  onRemove,
  capabilities,
  currentParticipantId,
}: {
  promptQueue: PromptQueueItem[];
  cancellingPromptIds: ReadonlySet<string>;
  onRemove: (messageId: string) => void;
  capabilities: SessionCapabilities;
  /** The viewer: their own prompts aren't labelled with their name. */
  currentParticipantId?: string | null;
}) {
  const pendingPrompts = promptQueue.filter((item) => item.status === "pending");
  if (pendingPrompts.length === 0) return null;

  return (
    <section aria-label="Queued prompts" className="mx-auto w-full min-w-0 max-w-4xl px-4 pt-3">
      <div className="max-h-48 overflow-y-auto rounded-t-xl border border-b-0 border-border bg-card/95 px-3 pb-3 pt-2 shadow-[0_-8px_30px_-22px_rgba(0,0,0,0.45)] backdrop-blur-xs">
        <ol className="divide-y divide-border-muted">
          {pendingPrompts.map((prompt) => (
            <li
              key={prompt.messageId}
              className="flex min-w-0 items-start gap-2 py-2.5 first:pt-1.5"
            >
              <ClockIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/70" />
              <div className="min-w-0 flex-1">
                <QueuedPromptAttribution
                  details={queuedPromptAttribution(prompt, currentParticipantId)}
                />
                <p className="whitespace-pre-wrap wrap-break-word text-sm text-secondary-foreground">
                  {prompt.content}
                </p>
              </div>
              {capabilities.lifecycle && (
                <button
                  type="button"
                  onClick={() => onRemove(prompt.messageId)}
                  disabled={cancellingPromptIds.has(prompt.messageId)}
                  className="shrink-0 rounded p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:cursor-wait disabled:opacity-50"
                  aria-label={`Remove queued prompt: ${prompt.content}`}
                  title="Remove queued prompt"
                >
                  <XIcon className="h-4 w-4" />
                </button>
              )}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function QueuedPromptAttribution({ details }: { details: string[] }) {
  if (details.length === 0) return null;
  return <p className="mb-0.5 text-xs text-muted-foreground">{details.join(" · ")}</p>;
}
