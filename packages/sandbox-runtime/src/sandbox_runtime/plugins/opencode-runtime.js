/**
 * Open-Inspect runtime policy for OpenCode.
 *
 * Older OpenCode 2 releases let the subagent tool choose between foreground
 * and background; this keeps their subagents in the foreground. Releases since
 * at least 2.5.1 have no such option and always use the background, which the
 * bridge handles by waiting for the subagents (harness/opencode_stream.py).
 *
 * Plain module, no imports: OpenCode loads `export default { id, setup }`.
 */
export default {
  id: "openinspect.runtime",
  setup: async (ctx) => {
    ctx.tool.hook("execute.before", (event) => {
      if (event.tool !== "subagent" || !event.input || typeof event.input !== "object") return;
      if (event.input.background) event.input = { ...event.input, background: false };
    });
  },
};
