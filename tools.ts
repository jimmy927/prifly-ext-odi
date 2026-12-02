/** The MCP tools this extension serves to sessions, as `activate` registers them. */

import { assistantTools } from "./assistant-correct";
import { type Auth, signInTool } from "./auth";
import { OLD_RABBIT_ENTRY, ownSecret, RABBIT_FIELD } from "./own-secret";
import type { ExtensionApi, ExtensionTool } from "./prifly-api";
import { rabbitTool } from "./rabbit";
import { releaseNoteTools } from "./release-note-card";
import { editTool } from "./release-note-edit";
import { replyTools } from "./support-reply";

export function odiTools(api: ExtensionApi, auth: Auth): ExtensionTool[] {
  // A tool that finds no sign-in starts the sign-in card itself.
  const creds = () => auth.creds({ prompt: true });
  return [
    signInTool(auth),
    ...replyTools(api, creds),
    ...assistantTools(api, creds),
    ...releaseNoteTools(api),
    editTool(api),
    rabbitTool(() => ownSecret(api, RABBIT_FIELD, OLD_RABBIT_ENTRY)),
  ];
}
