import { z } from "zod";

/** Where a session message was sent from. */
export const messageSourceSchema = z.enum([
  "web",
  "slack",
  "linear",
  "extension",
  "github",
  "automation",
  "agent",
  /** Sent with a personal access token, including the hosted MCP server's tools. */
  "api",
]);
export type MessageSource = z.infer<typeof messageSourceSchema>;
