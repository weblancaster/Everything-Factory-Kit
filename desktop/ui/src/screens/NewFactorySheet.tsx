import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { SlideOver } from "@/components/shell/SlideOver";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LIST_POLL_MS } from "@/factories";

/** CLI steps that turn a repo into a registered factory. */
export const NEW_FACTORY_STEPS = [
  { title: "Answer the setup interview", command: "efk interview start" },
  { title: "Decide on recommended tools and skills", command: "efk discover --json" },
  { title: "Create the factory", command: "efk init" },
  { title: "Register it in this app", command: "efk daemon install" },
] as const;

/** What the human pastes into their agent. Approvals stay with the human (START-HERE.md, efk skill). */
export const AGENT_REQUEST =
  "Set up Everything Factory (EFK) in this folder using the efk skill. Ask me each interview question and each recommendation one at a time and wait for my answer; never answer for me. Ask me whether this is a code or a folder factory. Run efk init and walk me through .factory/efk.yaml. Then run efk daemon install so the factory appears in the EFK desktop app. Do not approve the config or run efk apply for me; I approve it myself.";

const SKILLS_COMMAND = "efk skills install";
const APPEARS = `The factory appears here within ${LIST_POLL_MS / 1000} seconds.`;

type Clipboard = { writeText: (text: string) => Promise<void> } | undefined;
export type CopyOutcome = "copied" | "failed";

/** Clipboard write that never throws: a missing API or a rejected write is "failed". */
export async function copyText(text: string, clipboard: Clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard): Promise<CopyOutcome> {
  if (!clipboard) return "failed";
  try {
    await clipboard.writeText(text);
    return "copied";
  } catch {
    return "failed";
  }
}

const COPY_STATUS: Record<CopyOutcome, string> = { copied: "Copied", failed: "Couldn't copy. Select the text and copy it." };

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex list-none flex-col gap-2 rounded-lg bg-panel p-3">
      <p className="m-0 text-label font-medium text-ink">{n}. {title}</p>
      {children}
    </li>
  );
}

function CommandRow({ command, onCopy }: { command: string; onCopy: (text: string) => void }) {
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate font-mono text-label text-ink">{command}</code>
      <Button size="sm" variant="ghost" onClick={() => onCopy(command)}>Copy command</Button>
    </div>
  );
}

/** New factory sheet: set up with an AI agent (default) or run the CLI steps in a terminal. */
export function NewFactorySheet({ onClose, defaultMode = "agent" }: { onClose: () => void; defaultMode?: "agent" | "cli" }) {
  const [status, setStatus] = useState<CopyOutcome | null>(null);
  const copy = (text: string) => { void copyText(text).then(setStatus); };
  return (
    <SlideOver labelId="new-factory-title" title="New factory" subtitle="Set it up with your AI agent, or run the steps yourself in a terminal." onClose={onClose}
      footer={<p role="status" className="m-0 min-h-5 text-label text-ink-2">{status ? COPY_STATUS[status] : ""}</p>}>
      <Tabs defaultValue={defaultMode} onValueChange={() => setStatus(null)}>
        <TabsList aria-label="Setup method">
          <TabsTrigger value="agent" className="flex items-center gap-2">With your AI agent<Badge tone="accent">Recommended</Badge></TabsTrigger>
          <TabsTrigger value="cli">In a terminal</TabsTrigger>
        </TabsList>
        <TabsContent value="agent" className="flex flex-col gap-3">
          <ol className="m-0 flex flex-col gap-3 p-0">
            <Step n={1} title="Install or update the EFK skill in your agents">
              <CommandRow command={SKILLS_COMMAND} onCopy={copy} />
              <p className="m-0 text-label text-ink-2">Installs into every supported agent it finds. If it finds none, name yours: <code className="font-mono">efk skills install --harness &lt;id&gt;</code> (claude-code, codex, hermes, pi, antigravity).</p>
            </Step>
            <Step n={2} title="Open your agent in the repo folder">
              <p className="m-0 text-label text-ink-2">Start Claude Code, Codex, Hermes, Pi or Antigravity with the repo folder as its working directory.</p>
            </Step>
            <Step n={3} title="Paste this request">
              <p className="m-0 whitespace-pre-wrap rounded-md bg-card p-3 text-label text-ink">{AGENT_REQUEST}</p>
              <div><Button size="sm" variant="ghost" onClick={() => copy(AGENT_REQUEST)}>Copy request</Button></div>
            </Step>
          </ol>
          <p className="m-0 text-label text-ink-2">{APPEARS} Approve its config from its Inbox.</p>
        </TabsContent>
        <TabsContent value="cli" className="flex flex-col gap-3">
          <p className="m-0 text-label text-ink-2">Run these in the repo folder. Each command prints what to do next. Answer every interview question and decide every recommendation before efk init.</p>
          <ol className="m-0 flex flex-col gap-3 p-0">
            {NEW_FACTORY_STEPS.map((s, i) => (
              <Step key={s.command} n={i + 1} title={s.title}><CommandRow command={s.command} onCopy={copy} /></Step>
            ))}
          </ol>
          <p className="m-0 text-label text-ink-2">{APPEARS}</p>
        </TabsContent>
      </Tabs>
    </SlideOver>
  );
}
