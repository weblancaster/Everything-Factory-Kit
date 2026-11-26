import type { ReactNode } from "react";
import { Badge } from "@/components/ds/Badge";
import { CopyButton } from "@/components/ds/CopyButton";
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

/**
 * The one prompt the human gives their agent: self-contained, approvals stay with the human (START-HERE.md, efk skill).
 * Names only harnesses EFK can install the skill into (internal/skills/install.go Dir).
 */
export const AGENT_REQUEST =
  "Set up Everything Factory (EFK) in this folder. First make sure you have the efk skill: run efk skills install (if it says no agent harness was detected, run efk skills install --harness <your id>, where the id is claude-code, codex, hermes or pi). Then run efk skills list, take the dir of your harness, and read efk/SKILL.md inside that dir. Follow the efk skill: ask me each interview question and each recommendation one at a time and wait for my answer; never answer for me. Ask me whether this is a code or a folder factory. Run efk init and walk me through .factory/efk.yaml. Then run efk daemon install so the factory appears in the EFK desktop app. Do not approve the config or run efk apply for me; I approve it myself.";

const APPEARS = `The factory appears here within ${LIST_POLL_MS / 1000} seconds.`;

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex list-none flex-col gap-2 rounded-lg bg-panel p-3">
      <p className="m-0 text-label font-medium text-ink">{n}. {title}</p>
      {children}
    </li>
  );
}

/** New factory sheet: one prompt for your AI agent (default), or the CLI steps for a terminal. */
export function NewFactorySheet({ onClose, defaultMode = "agent" }: { onClose: () => void; defaultMode?: "agent" | "cli" }) {
  return (
    <SlideOver labelId="new-factory-title" title="New factory" subtitle="Let your AI agent set it up, or run the steps yourself in a terminal." onClose={onClose}>
      <Tabs defaultValue={defaultMode}>
        <TabsList aria-label="Setup method">
          <TabsTrigger value="agent" className="flex items-center gap-2">With your AI agent<Badge tone="accent">Recommended</Badge></TabsTrigger>
          <TabsTrigger value="cli">In a terminal</TabsTrigger>
        </TabsList>
        <TabsContent value="agent" className="flex flex-col gap-3">
          <p className="m-0 text-label text-ink-2">Paste this into your AI agent (Claude Code, Codex, Hermes or Pi), started in the repo folder.</p>
          <div className="flex flex-col gap-3 rounded-lg bg-panel p-3">
            <p className="m-0 whitespace-pre-wrap text-body text-ink">{AGENT_REQUEST}</p>
            <div><CopyButton text={AGENT_REQUEST} what="request" /></div>
          </div>
          <p className="m-0 text-label text-ink-2">{APPEARS} Approve its config from its Inbox.</p>
        </TabsContent>
        <TabsContent value="cli" className="flex flex-col gap-3">
          <p className="m-0 text-label text-ink-2">Run these in the repo folder. Each command prints what to do next. Answer every interview question and decide every recommendation before efk init.</p>
          <ol className="m-0 flex flex-col gap-3 p-0">
            {NEW_FACTORY_STEPS.map((s, i) => (
              <Step key={s.command} n={i + 1} title={s.title}>
                <div className="flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-label text-ink">{s.command}</code>
                  <CopyButton text={s.command} what="command" />
                </div>
              </Step>
            ))}
          </ol>
          <p className="m-0 text-label text-ink-2">{APPEARS}</p>
        </TabsContent>
      </Tabs>
    </SlideOver>
  );
}
