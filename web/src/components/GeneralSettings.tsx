import { CheckIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { ModelPicker } from "~/components/ModelPicker";
import { SettingsPane } from "~/components/SettingsPane";
import { VoicePicker } from "~/components/VoicePicker";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Separator } from "~/components/ui/separator";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { branchTemplate, DEFAULT_BRANCH_TEMPLATE } from "~/lib/branchTemplate";
import { pickerInstances } from "~/lib/models";
import { useCodeWrap } from "~/lib/markdownPrefs";
import { LEVELS } from "~/lib/permissions";
import { forgetVoices } from "~/lib/voices";
import { cn } from "~/lib/utils";
import type { HarnessMeta, Issue, PermissionLevel, UserConfig } from "~/protocol";

// A stand-in issue, so the preview shows a real answer rather than describing one.
const sampleIssue: Issue = {
  number: 482,
  title: "Token refresh 500s after 24h",
  url: "",
  labels: [{ name: "bug" }],
};

// Radix rejects "" as a Select value.
const UNSET = "__omniplex_unset__";

type BranchPreview = { text: string; bad: boolean };

// What the template makes of the sample issue, or why it cannot be saved.
function branchPreview(value: string): BranchPreview {
  const { format, error } = branchTemplate(value);
  if (error) return { text: error, bad: true };
  const out = format(sampleIssue);
  return out
    ? { text: out, bad: false }
    : { text: "the template makes nothing for the sample issue", bad: true };
}

function BranchFormatField({
  value,
  preview,
  onChange,
}: {
  value: string;
  preview: BranchPreview;
  onChange: (v: string) => void;
}) {
  return (
    <div data-setting="branch-format" className="space-y-1.5">
      <Label htmlFor="settings-branch-format">Branch names from issues</Label>
      <p className="text-muted-foreground text-[11px]">
        Names the copies started from your open GitHub issues. {"{number}"} is the issue number
        and {"{title}"} its title, lowercased with dashes. Leave it empty for the default.
      </p>
      <Input
        id="settings-branch-format"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={DEFAULT_BRANCH_TEMPLATE}
        spellCheck={false}
        className="font-mono md:text-[12px]"
      />
      <p
        className={cn(
          "font-mono text-[11px] break-all",
          preview.bad ? "text-attention-foreground" : "text-muted-foreground",
        )}
      >
        #{sampleIssue.number} → {preview.text}
      </p>
    </div>
  );
}

/**
 * The ElevenLabs key. It saves on its own, straight away, because the server
 * checks it with ElevenLabs as it stores it, and it never comes back: once set
 * this says so and offers to remove it, nothing more.
 */
function ElevenLabsKeyField({
  hasKey,
  onSet,
}: {
  hasKey: boolean;
  onSet: (key: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string) => {
    setBusy(true);
    setError(null);
    try {
      await onSet(key);
      // Another key is another account, with its own voices.
      forgetVoices();
      setDraft("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-setting="elevenlabs-key" className="space-y-1.5">
      <Label htmlFor={hasKey ? undefined : "settings-elevenlabs-key"}>ElevenLabs API key</Label>
      {hasKey ? (
        <div className="flex items-center gap-2">
          <p className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 text-[13px] md:min-h-9">
            <CheckIcon className="text-success size-4 shrink-0" />
            Key saved
          </p>
          <Button variant="outline" disabled={busy} onClick={() => void run("")}>
            {busy ? "Removing…" : "Remove"}
          </Button>
        </div>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim()) void run(draft.trim());
          }}
        >
          <Input
            id="settings-elevenlabs-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="sk_…"
            className="min-w-0 flex-1 font-mono md:text-[12px]"
          />
          <Button type="submit" variant="outline" disabled={busy || !draft.trim()}>
            {busy ? "Checking…" : "Save key"}
          </Button>
        </form>
      )}
      {error ? (
        <p role="alert" className="text-attention-foreground text-[11px] break-words">
          {error}
        </p>
      ) : (
        <p className="text-muted-foreground text-[11px]">
          {hasKey
            ? "Messages get a play button and the composer a mic. Stored on this machine and never shown again."
            : "Turns on reading messages aloud and dictation. Saved as soon as ElevenLabs accepts it."}
        </p>
      )}
    </div>
  );
}

/** The ElevenLabs key, and once there is one, the voice messages are read in
    and how dictation comes back. */
function VoiceSettings({
  hasKey,
  onSetKey,
  voice,
  onVoice,
  cleanup,
  onCleanup,
}: {
  hasKey: boolean;
  onSetKey: (key: string) => Promise<void>;
  voice: string;
  onVoice: (voice: string) => void;
  cleanup: boolean;
  onCleanup: (on: boolean) => void;
}) {
  return (
    <div className="space-y-3">
      <h3 className="text-[12px] font-medium">Read aloud and dictation</h3>
      <ElevenLabsKeyField hasKey={hasKey} onSet={onSetKey} />
      {hasKey && (
        <div data-setting="voice" className="space-y-1.5">
          <Label htmlFor="settings-voice">Default voice</Label>
          <VoicePicker id="settings-voice" value={voice} onChange={onVoice} />
          <p className="text-muted-foreground text-[11px]">
            {voice
              ? "What messages are read in, unless a project picks its own."
              : "Pick one to read messages aloud."}
          </p>
        </div>
      )}
      {hasKey && (
        <div data-setting="dictation-cleanup" className="flex items-start gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor="settings-dictation-cleanup">Clean up dictation</Label>
            <p className="text-muted-foreground text-[11px]">
              Fixes punctuation and drops filler words before the text lands. Uses the thread's
              model and adds a second or two; a new thread's first message is left as heard.
            </p>
          </div>
          <Switch
            id="settings-dictation-cleanup"
            checked={cleanup}
            onCheckedChange={onCleanup}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Kept on this device rather than in the config, and so applied as it is
 * flipped, not on Save: how code reads is a property of the screen.
 */
function CodeWrapField() {
  const [wrap, setWrap] = useCodeWrap();
  return (
    <div data-setting="code-wrap" className="flex items-start gap-3">
      <div className="min-w-0 flex-1 space-y-1.5">
        <Label htmlFor="settings-code-wrap">Wrap long lines in code blocks</Label>
        <p className="text-muted-foreground text-[11px]">
          In messages and Markdown files, rather than scrolling sideways. The button on each code
          block flips the same setting. This device only, and applies straight away.
        </p>
      </div>
      <Switch id="settings-code-wrap" checked={wrap} onCheckedChange={setWrap} />
    </div>
  );
}

/**
 * The prompt assistant chats run on. It opens on the built-in one so editing
 * starts from something; saved equal to that, or empty, it stays the default
 * and follows the built-in one when that changes.
 */
function AssistantPromptField({
  value,
  defaultPrompt,
  onChange,
}: {
  value: string;
  defaultPrompt: string;
  onChange: (prompt: string) => void;
}) {
  // Held here, so clearing the box to write a new one does not snap the
  // default back in.
  const [text, setText] = useState(value || defaultPrompt);
  const edit = (next: string) => {
    setText(next);
    onChange(next.trim() === "" || next === defaultPrompt ? "" : next);
  };
  return (
    <div data-setting="assistant-prompt" className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Label htmlFor="settings-assistant-prompt" className="flex-1">
          Assistant prompt
        </Label>
        {text !== defaultPrompt && defaultPrompt && (
          <Button variant="ghost" size="sm" onClick={() => edit(defaultPrompt)}>
            Reset
          </Button>
        )}
      </div>
      <Textarea
        id="settings-assistant-prompt"
        value={text}
        onChange={(e) => edit(e.target.value)}
        placeholder={defaultPrompt}
        rows={6}
        className="text-[13px] md:text-[12px]"
      />
      <p className="text-muted-foreground text-[11px]">
        The system prompt assistant chats run on, in place of Omniplex's. Takes effect on the next chat.
      </p>
    </div>
  );
}

/**
 * The operator's own settings, kept in ~/.omniplex/config.json on the machine
 * running Omniplex. A project's own choices win over the defaults here; these
 * only decide what a project's first thread starts on.
 */
export function GeneralSettings({
  userConfig,
  harnesses,
  onSave,
  hasElevenLabsKey,
  onSetElevenLabsKey,
  defaultAssistantPrompt = "",
  onBack,
}: {
  userConfig: UserConfig;
  harnesses: HarnessMeta[];
  onSave: (cfg: UserConfig) => Promise<void>;
  /** Whether the server holds an ElevenLabs key. */
  hasElevenLabsKey: boolean;
  /** Stores a key, or removes the stored one when given "". */
  onSetElevenLabsKey: (key: string) => Promise<void>;
  /** The built-in assistant prompt, what an empty one means. */
  defaultAssistantPrompt?: string;
  onBack?: () => void;
}) {
  const [cfg, setCfg] = useState<UserConfig>(userConfig);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = (p: Partial<UserConfig>) => {
    setSaved(false);
    setCfg((c) => ({ ...c, ...p }));
  };

  const branch = useMemo(() => branchPreview(cfg.branchFormat ?? ""), [cfg.branchFormat]);
  const defaultInstance = pickerInstances(harnesses).find((i) => i.id === cfg.defaultInstance);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(cfg);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsPane
      title="General"
      description="Yours, on every project. A project's own choices win."
      onBack={onBack}
      error={error}
      footer={
        <Button disabled={busy || saved || branch.bad} onClick={save}>
          {busy ? "Saving…" : saved ? "Saved" : "Save"}
        </Button>
      }
    >
      <div data-setting="projects-dir" className="space-y-1.5">
        <Label htmlFor="settings-projects-dir">Projects folder</Label>
        <Input
          id="settings-projects-dir"
          value={cfg.projectsDir ?? ""}
          onChange={(e) => patch({ projectsDir: e.target.value })}
          placeholder="~/Omniplex"
          spellCheck={false}
          className="font-mono md:text-[12px]"
        />
        <p className="text-muted-foreground text-[11px]">
          Where a new project gets its folder when you give it only a name.
        </p>
      </div>

      <Separator />

      <div data-setting="default-model" className="space-y-1.5">
        <Label htmlFor="settings-default-model">Default model</Label>
        <div className="flex items-center gap-2">
          <ModelPicker
            id="settings-default-model"
            harnesses={harnesses}
            value={{
              harness: defaultInstance?.driver ?? "",
              instance: cfg.defaultInstance ?? "",
              model: cfg.defaultModel ?? "",
            }}
            onChange={(next) => patch({ defaultInstance: next.instance, defaultModel: next.model })}
            className="min-w-0 flex-1"
          />
          {cfg.defaultInstance && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => patch({ defaultInstance: "", defaultModel: "" })}
            >
              Clear
            </Button>
          )}
        </div>
        <p className="text-muted-foreground text-[11px]">
          {cfg.defaultInstance
            ? "What a project's first thread starts on."
            : "Not set. A project's first thread starts on the first account that is signed in."}
        </p>
      </div>

      <div data-setting="default-level" className="space-y-1.5">
        <Label htmlFor="settings-default-level">Default permissions</Label>
        <Select
          value={cfg.defaultLevel || UNSET}
          onValueChange={(v) => patch({ defaultLevel: v === UNSET ? "" : (v as PermissionLevel) })}
        >
          <SelectTrigger id="settings-default-level" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={UNSET}>The harness's own default</SelectItem>
            {LEVELS.map((l) => (
              <SelectItem key={l.id} value={l.id}>
                {l.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div data-setting="pin-new-threads" className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="settings-pin-new-threads">Pin new threads</Label>
          <p className="text-muted-foreground text-[11px]">
            Whether the pin beside a new thread's composer starts on. You can still flip it before
            sending.
          </p>
        </div>
        <Switch
          id="settings-pin-new-threads"
          checked={cfg.pinNewThreads !== false}
          onCheckedChange={(on) => patch({ pinNewThreads: on })}
        />
      </div>

      <div data-setting="suggest-prompts" className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="settings-suggest-prompts">Suggest a next prompt</Label>
          <p className="text-muted-foreground text-[11px]">
            After a turn, offer the agent's guess at your next message. Takes effect when a session
            next starts.
          </p>
        </div>
        <Switch
          id="settings-suggest-prompts"
          checked={cfg.suggestPrompts !== false}
          onCheckedChange={(on) => patch({ suggestPrompts: on })}
        />
      </div>

      <div data-setting="auto-update-harnesses" className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="settings-auto-update-harnesses">Keep harness CLIs up to date</Label>
          <p className="text-muted-foreground text-[11px]">
            Runs each agent CLI's own update hourly. Turn off to pin a version.
          </p>
        </div>
        <Switch
          id="settings-auto-update-harnesses"
          checked={cfg.autoUpdateHarnesses !== false}
          onCheckedChange={(on) => patch({ autoUpdateHarnesses: on })}
        />
      </div>

      <CodeWrapField />

      <Separator />

      <AssistantPromptField
        value={cfg.assistantPrompt ?? ""}
        defaultPrompt={defaultAssistantPrompt}
        onChange={(assistantPrompt) => patch({ assistantPrompt })}
      />

      <Separator />

      <BranchFormatField
        value={cfg.branchFormat ?? ""}
        preview={branch}
        onChange={(v) => patch({ branchFormat: v })}
      />

      <Separator />

      <VoiceSettings
        hasKey={hasElevenLabsKey}
        onSetKey={onSetElevenLabsKey}
        voice={cfg.voice ?? ""}
        onVoice={(voice) => patch({ voice })}
        cleanup={cfg.dictationCleanup === true}
        onCleanup={(on) => patch({ dictationCleanup: on })}
      />
    </SettingsPane>
  );
}
