import { useEffect, useRef, type RefObject } from "react";

import { overPromptLimit, sendPayload, type Attachment } from "~/lib/attachments";
import { submittedComposerAction } from "~/lib/composerItems";
import { withMentions, type ThreadMention } from "~/lib/threadMentions";
import type { ComposerItem, Delivery } from "~/protocol";

import type { ComposerAttachments } from "../Composer";

const NO_MENTIONS: readonly ThreadMention[] = [];

/**
 * Whether the message can go, and sending it: as a prompt, or as the client or
 * adapter action its leading command names.
 */
export function useComposerSend({
  draft,
  draftRef,
  changeDraft,
  attachments,
  mentions = NO_MENTIONS,
  onMentionsSent,
  disabled,
  sendDisabled,
  waiting,
  catalogueReady,
  items,
  onSend,
  onCommandUsed,
  runClientAction,
  onRunComposerAction,
}: {
  draft: string;
  draftRef: RefObject<string>;
  changeDraft: (next: string) => void;
  attachments: Attachment[];
  /** Threads staged to go with the message, as links at its end. */
  mentions?: readonly ThreadMention[];
  /** The staged threads went with a prompt: the composer lets them go. */
  onMentionsSent?: () => void;
  disabled: boolean;
  sendDisabled: boolean;
  /** A message from this thread is held for its uploads. Another would
      overtake it, so nothing goes until it has. */
  waiting: boolean;
  catalogueReady: boolean;
  items: ComposerItem[];
  onSend: (text: string, attached: ComposerAttachments, delivery?: Delivery) => void;
  onCommandUsed?: (insertText: string) => void;
  runClientAction: (action: string) => void;
  onRunComposerAction?: (action: string, args: string, invocation: string) => Promise<void>;
}) {
  // A file still on its way up counts: the message is held until it lands,
  // so on a slow connection hitting send does not wait on the upload too.
  // A thread named on its own is a message too: "look at this one".
  const sendableAttachments = attachments.filter((a) => a.status !== "error").length + mentions.length;
  // A scheduled prompt keeps its text and images, not files. And it takes the
  // images there are when it is scheduled: unlike a send, it does not wait for
  // one still going up, which would quietly be left out.
  // Nor the threads named beside it, which live in this composer only.
  const scheduleBlock = attachments.some((a) => a.kind === "file" && a.status !== "error")
    ? "Not with files attached"
    : mentions.length > 0
      ? "Not with threads mentioned"
    : attachments.some((a) => a.status === "uploading")
      ? "Once the uploads finish"
      : undefined;
  // The server would refuse it, and a refused send has already cleared the
  // composer by the time it says so.
  const tooMuch = overPromptLimit(attachments);
  // A file not read back yet would be left out without a word.
  const restoring = attachments.some((a) => a.status === "restoring");
  const cannotSend =
    disabled ||
    sendDisabled ||
    waiting ||
    restoring ||
    tooMuch ||
    (!draft.trim() && sendableAttachments === 0);

  // `delivery` reaches only a prompt: a command runs now or not at all.
  // `then` runs once the message is handed off (a prompt to the outbox, an
  // action once it returns), and never for one held back:
  // send-and-start-a-new-thread must not leave a draft behind unsent.
  // `text` stands in for the draft when something other than typing supplies
  // the message, such as a suggested next prompt, so it goes the same way.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const send = async (delivery?: Delivery, then?: () => void, text = draft) => {
    const t = text.trim();
    // A message may be nothing but attachments: "what is this?" is often the
    // whole question, and the picture or the file is the rest of it.
    if ((!t && sendableAttachments === 0) || disabled || sendDisabled || waiting) return;
    if (tooMuch || restoring) return;
    if (t.startsWith("/") && !catalogueReady) return;
    // Recorded on submit rather than on completion: choosing from the menu is
    // browsing, sending is the use. The token is reported whatever the message
    // turns out to do — a prompt, a client action, an adapter action — because
    // all three are things the user reached for. Matched against the catalogue
    // rather than assumed to start with a slash: Codex's own skills trigger on
    // `$`, and a message beginning with a word that is not a command at all is
    // not a use of anything.
    const leading = t.split(/\s/, 1)[0] ?? "";
    const used = items.find((item) => item.insertText === leading);
    if (used) onCommandUsed?.(used.insertText);
    const intercepted = submittedComposerAction(t, items);
    if (intercepted?.item.behavior === "client-action") {
      changeDraft("");
      // Nothing went to the thread: the action is this screen's, and leaving
      // for a new thread would take away whatever it just opened.
      if (intercepted.item.action) runClientAction(intercepted.item.action);
      return;
    }
    if (intercepted?.item.behavior === "adapter-action" && intercepted.item.action) {
      try {
        const submittedDraft = draftRef.current;
        await onRunComposerAction?.(intercepted.item.action, intercepted.args, t);
        // Written over while it ran, the composer is someone's next message:
        // it stays, and so do they.
        if (draftRef.current !== submittedDraft) return;
        changeDraft("");
        // Gone to another thread while it ran: they have moved on already,
        // and a new draft now would pull them out of wherever they went.
        if (live.current) then?.();
      } catch {
        // App reports the provider error. Retain the command so it can be
        // retried or edited, without leaving a rejected promise behind.
      }
      return;
    }
    onSend(withMentions(t, mentions), sendPayload(attachments), delivery);
    changeDraft("");
    if (mentions.length > 0) onMentionsSent?.();
    then?.();
  };

  return { send, cannotSend, sendableAttachments, scheduleBlock, tooMuch };
}
