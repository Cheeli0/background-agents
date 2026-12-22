/**
 * Pure sanitizers for Slack `mrkdwn` text supplied by an untrusted source
 * (e.g., an agent inside a sandbox). The control plane composes these into
 * `sanitizeAgentText` before handing text to `chat.postMessage`.
 */

export type MentionPolicy = "allow" | "escape" | "strip";

export interface SanitizeOptions {
  mentionsPolicy: MentionPolicy;
  maxLength: number;
}

export interface SanitizeResult {
  text: string;
  truncated: boolean;
  strippedBroadcasts: boolean;
  mentionsModified: boolean;
}

const TRUNCATION_MARKER = "… (truncated)";

// Sticky head of a `<@ID>` token, matched at one `<` inside a `>`-delimited segment. The token
// continues to the end of the segment, so the head must be followed by `|label` or the segment
// end. See `replaceSegmentTokens`.
const USER_MENTION_HEAD_RE = /<@([A-Z0-9]+)(?=\||$)/y;
const LINK_SCHEMES = ["http://", "https://", "mailto:"];

const BROADCAST_NAMES = ["channel", "here", "everyone"];
const SUBTEAM_PREFIX = "<!subteam^";

/**
 * Start of the `<!channel`, `<!here`, `<!everyone` or `<!subteam^ID` head (and, when
 * `mentions` is set, the `<@ID` head) that ends exactly at the end of `out`, searching no
 * earlier than `floor`; -1 if there is none.
 */
function broadcastHeadEndingHere(out: string[], floor: number, mentions: boolean): number {
  const end = out.length;
  let found = -1;
  if (mentions) {
    let id = end;
    while (id > floor && /[A-Z0-9]/.test(out[id - 1])) id--;
    const at = id - 2;
    if (id < end && at >= floor && out[at] === "<" && out[at + 1] === "@") found = at;
  }
  for (const name of BROADCAST_NAMES) {
    const at = end - name.length - 2;
    if (at >= floor && out.slice(at, end).join("") === `<!${name}`) found = at;
  }
  let run = end;
  while (run > floor && /[A-Za-z0-9]/.test(out[run - 1])) run--;
  const at = run - SUBTEAM_PREFIX.length;
  if (run < end && at >= floor && out.slice(at, run).join("") === SUBTEAM_PREFIX) {
    found = found === -1 ? at : Math.min(found, at);
  }
  return found;
}

/**
 * Remove Slack broadcast tokens, including labelled forms (`<!here|here>`). Removing one
 * token can join its neighbours into a new one (`<!<!here>here>` leaves `<!here>`), so the
 * text is rebuilt left to right and each `>` closes what the output so far has open. That
 * reaches the fixed point in one pass, however deeply tokens nest.
 *
 * A head spanning an earlier removal only forms once that removal is done, so it must not
 * claim a `>` ahead of a head that was already whole there: such a `>` takes the whole head
 * first and falls back to the rebuilt one only when there is none.
 */
export function stripBroadcastMentions(text: string): string {
  return stripTokens(text, null).text;
}

interface StripResult {
  text: string;
  broadcasts: boolean;
  mentions: boolean;
}

/**
 * The scan behind {@link stripBroadcastMentions}. A non-null `policy` ("escape" or "strip")
 * also rewrites `<@ID>` user mentions in the same scan, so a mention wrapping a broadcast
 * (or the reverse) is handled however deeply they alternate.
 */
function stripTokens(text: string, policy: "escape" | "strip" | null): StripResult {
  const mentions = policy !== null;
  let removedBroadcast = false;
  let rewroteMention = false;
  const out: string[] = [];
  let segmentStart = 0; // index in `out` just after its last `>`
  let wholeFrom = 0; // heads starting here or later contain no removal
  let labelledHead = -1; // leftmost head in the open segment already followed by `|`
  let wholeLabelledHead = -1; // the same, among heads starting at or after `wholeFrom`
  for (const char of text) {
    if (char === "|" && (labelledHead === -1 || wholeLabelledHead === -1)) {
      const head = broadcastHeadEndingHere(out, segmentStart, mentions);
      if (head !== -1 && labelledHead === -1) labelledHead = head;
      if (head >= wholeFrom && wholeLabelledHead === -1) wholeLabelledHead = head;
    } else if (char === ">") {
      const bare = broadcastHeadEndingHere(out, segmentStart, mentions);
      let head = bare >= wholeFrom ? bare : -1;
      if (wholeLabelledHead !== -1 && (head === -1 || wholeLabelledHead < head)) {
        head = wholeLabelledHead;
      }
      if (head === -1) {
        head =
          labelledHead === -1 ? bare : bare === -1 ? labelledHead : Math.min(bare, labelledHead);
      }
      if (head !== -1) {
        const isMention = out[head + 1] === "@";
        const id = isMention
          ? out
              .slice(head + 2)
              .join("")
              .match(/^[A-Z0-9]+/)![0]
          : "";
        out.length = head;
        if (isMention) {
          rewroteMention = true;
          if (policy === "escape") out.push("@", ...id);
        } else {
          removedBroadcast = true;
        }
        wholeFrom = head;
        wholeLabelledHead = -1;
        if (labelledHead >= head) labelledHead = -1;
        continue;
      }
      segmentStart = out.length + 1;
      wholeFrom = segmentStart;
      labelledHead = -1;
      wholeLabelledHead = -1;
    }
    out.push(char);
  }
  return { text: out.join(""), broadcasts: removedBroadcast, mentions: rewroteMention };
}

/**
 * Escape text for literal display inside Slack `mrkdwn`: `&`, `<`, and `>`
 * become entities, which neutralizes every control sequence (broadcast and
 * user mentions, links). For untrusted display *labels* — unlike
 * {@link sanitizeAgentText}, which preserves intentional formatting in prose.
 */
export function escapeMrkdwnText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Rewrite `>`-terminated tokens by scanning each `>`-delimited segment once. `rewrite`
 * gets a segment and returns its replacement (without the `>`), or null to keep it. This
 * stays linear where a regex with an open-ended label rescans the rest of the input from
 * every unclosed prefix, or one pass per token when balanced tokens nest.
 */
function mapSegments(text: string, rewrite: (segment: string) => string | null): string {
  let result = "";
  let start = 0;
  for (let end = text.indexOf(">"); end !== -1; end = text.indexOf(">", start)) {
    const segment = text.slice(start, end);
    result += rewrite(segment) ?? `${segment}>`;
    start = end + 1;
  }
  return result + text.slice(start);
}

/**
 * Replace the leftmost token in each segment whose head (a sticky pattern) matches at a
 * `<`. The label may contain `<`, so `<!here|<x>` is still one token ending at the first `>`.
 */
function replaceSegmentTokens(
  text: string,
  head: RegExp,
  replacement: (match: RegExpExecArray) => string
): string {
  return mapSegments(text, (segment) => {
    for (let at = segment.indexOf("<"); at !== -1; at = segment.indexOf("<", at + 1)) {
      head.lastIndex = at;
      const match = head.exec(segment);
      if (match) return segment.slice(0, at) + replacement(match);
    }
    return null;
  });
}

/**
 * Unwrap the leftmost `<url>` or `<url|label>` token that ends at the end of `segment`
 * (the text between two `>` characters), or return null when there is none. The URL runs
 * from just after a `<` up to the first `|`, whitespace, or end of segment, so every `<`
 * before that terminator shares it and the segment is scanned once.
 */
function unwrapSegmentLink(segment: string): string | null {
  let from = 0;
  // First `<` at or after `from`, kept across fields so no stretch is searched twice.
  let open = segment.indexOf("<");
  while (from <= segment.length) {
    let end = from;
    while (end < segment.length && segment[end] !== "|" && !/\s/.test(segment[end])) end++;
    const hasLabel = segment[end] === "|";
    let start = open;
    if (end < segment.length && !hasLabel) {
      // Whitespace ends every candidate in this field.
      from = end + 1;
      if (start !== -1 && start < from) open = segment.indexOf("<", from);
      continue;
    }
    for (; start !== -1 && start < end; start = segment.indexOf("<", start + 1)) {
      const scheme = LINK_SCHEMES.find((candidate) => segment.startsWith(candidate, start + 1));
      if (scheme && end > start + 1 + scheme.length) {
        return segment.slice(0, start) + segment.slice(start + 1, end);
      }
    }
    open = start;
    if (!hasLabel) return null;
    from = end + 1;
  }
  return null;
}

/** Replace `<url|label>` links with the bare URL, so the label cannot disguise the target. */
export function sanitizeLinks(text: string): string {
  return mapSegments(text, unwrapSegmentLink);
}

export function applyMentionPolicy(text: string, policy: MentionPolicy): string {
  if (policy === "allow") return text;
  if (policy === "escape") {
    return replaceSegmentTokens(text, USER_MENTION_HEAD_RE, (match) => `@${match[1]}`);
  }
  return replaceSegmentTokens(text, USER_MENTION_HEAD_RE, () => "");
}

export function truncateForSlack(
  text: string,
  maxLength: number
): { text: string; truncated: boolean } {
  if (text.length <= maxLength) return { text, truncated: false };
  if (maxLength < TRUNCATION_MARKER.length) {
    return { text: TRUNCATION_MARKER.slice(0, maxLength), truncated: true };
  }
  return {
    text: text.slice(0, maxLength - TRUNCATION_MARKER.length) + TRUNCATION_MARKER,
    truncated: true,
  };
}

export function sanitizeAgentText(text: string, opts: SanitizeOptions): SanitizeResult {
  let current = text;
  let strippedBroadcasts = false;
  let mentionsModified = false;
  const policy = opts.mentionsPolicy === "allow" ? null : opts.mentionsPolicy;

  // Repeat until nothing changes: unwrapping a link can expose a token for the scan, and
  // a scan can expose a link. Mentions and broadcasts nest freely inside one scan.
  for (;;) {
    const afterLinks = sanitizeLinks(current);
    const scanned = stripTokens(afterLinks, policy);
    mentionsModified ||= scanned.mentions;
    strippedBroadcasts ||= scanned.broadcasts;
    if (scanned.text === current) break;
    current = scanned.text;
  }

  const truncated = truncateForSlack(current, opts.maxLength);

  return {
    text: truncated.text,
    truncated: truncated.truncated,
    strippedBroadcasts,
    mentionsModified,
  };
}
