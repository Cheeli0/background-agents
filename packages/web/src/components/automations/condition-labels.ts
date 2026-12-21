export const CONDITION_LABELS: Record<string, string> = {
  sentry_project: "Sentry Project",
  sentry_level: "Error Level",
  jsonpath: "JSONPath Filter",
  branch: "Head branch",
  target_branch: "Target branch",
  label: "Label",
  path_glob: "Path Glob",
  actor: "Actor",
  conclusion: "Conclusion",
  check_conclusion: "Check Conclusion",
  workflow_name: "Workflow Name",
  workflow_event: "Workflow Event",
  draft: "Draft",
  comment_target: "Comment on",
  linear_status: "Linear Status",
  text_match: "Message Text",
  slack_channel: "Slack Channel",
  slack_actor: "Slack User",
};

/** The label for a condition type, naming the text a `text_match` reads for the trigger's source. */
export function conditionLabel(type: string, source?: string): string {
  if (type === "text_match" && source === "github") return "Comment Text";
  return CONDITION_LABELS[type] || type;
}
