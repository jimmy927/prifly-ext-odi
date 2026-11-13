/** The MCP tools this extension serves to sessions, as `activate` registers them. */

import { assistantTools } from "./assistant-correct";
import type { ExtensionApi, ExtensionTool } from "./prifly-api";
import { rabbitTool } from "./rabbit";
import { releaseNoteTools } from "./release-note-card";
import type { Creds } from "./support-api";
import { replyTools } from "./support-reply";

export function odiTools(api: ExtensionApi, creds: () => Promise<Creds>): ExtensionTool[] {
  return [
    ...replyTools(api, creds),
    ...assistantTools(api, creds),
    ...releaseNoteTools(api),
    rabbitTool(async (name) => (await api.vault?.read(name)) ?? null),
  ];
}
