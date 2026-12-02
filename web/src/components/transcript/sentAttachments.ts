import type { AttachedFile } from "~/lib/artefacts";
import type { Attachment } from "~/lib/attachments";
import { toStore } from "~/rows";

/** A file on a prompt, with its size when this client knows it first hand. */
export type PromptFile = AttachedFile & { size?: number };

/**
 * What a prompt this client sent carries, drawn before the server has a copy
 * to read it back from: the pictures from the previews still in this page,
 * by the store's id once uploaded (so the server's copy, which names them by
 * it, takes over the same tiles), and the files from what was picked.
 */
export function sentAttachments(attachments: readonly Attachment[]) {
  const previews: Record<string, string> = {};
  const files: PromptFile[] = [];
  for (const a of attachments) {
    if (toStore(a)) {
      if (a.previewUrl) previews[a.id ?? a.key] = a.previewUrl;
    } else {
      files.push({ name: a.name, mediaType: a.mediaType ?? "", artefactId: a.artefactId ?? a.key, size: a.size });
    }
  }
  return { previews, files };
}
