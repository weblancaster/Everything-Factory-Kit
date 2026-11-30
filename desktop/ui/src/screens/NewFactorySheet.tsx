import { CopyButton } from "@/components/ds/CopyButton";
import { SlideOver } from "@/components/shell/SlideOver";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AGENT_REQUEST, APPEARS, NEW_FACTORY_STEPS, Step } from "./setup/OtherWays";
import { SETUP_COPY, SetupWizard, type SetupBridge } from "./setup/SetupWizard";

// The agent and terminal paths live in setup/OtherWays now; existing imports keep working.
export { AGENT_REQUEST, NEW_FACTORY_STEPS } from "./setup/OtherWays";

/**
 * New factory sheet: set it up in this app (default; needs the desktop app's `setup` bridge), hand one prompt to your
 * AI agent, or run the CLI steps in a terminal.
 */
export function NewFactorySheet({ onClose, defaultMode = "app", setup, pack }: { onClose: () => void; defaultMode?: "app" | "agent" | "cli"; setup?: SetupBridge; /** Use this pack: the sheet starts the folder's interview from it. */ pack?: { id: string; name: string } }) {
  return (
    <SlideOver labelId="new-factory-title" title="New factory" subtitle={pack ? `Start from the pack “${pack.name}”: pick an empty folder.` : "Set it up here, with your AI agent, or in a terminal."} onClose={onClose}>
      <Tabs defaultValue={pack ? "app" : defaultMode}>
        <TabsList aria-label="Setup method">
          <TabsTrigger value="app">In this app</TabsTrigger>
          <TabsTrigger value="agent">With your AI agent</TabsTrigger>
          <TabsTrigger value="cli">In a terminal</TabsTrigger>
        </TabsList>
        <TabsContent value="app" className="flex flex-col gap-3">
          {setup ? <SetupWizard {...setup} pack={pack} /> : <p className="m-0 text-label text-ink-2">{SETUP_COPY.browserOnly}</p>}
        </TabsContent>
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
