import { WizardModal } from "@/components/shell/WizardModal";
import { OtherWays } from "./setup/OtherWays";
import { SETUP_COPY, SetupWizard, type SetupBridge } from "./setup/SetupWizard";

// The agent and terminal paths live in setup/OtherWays now; existing imports keep working.
export { AGENT_REQUEST, NEW_FACTORY_STEPS } from "./setup/OtherWays";

/**
 * New factory: one centred modal with five stages (Folder, About, Workflows, Tools, Create). Setting up in the app needs the
 * desktop app's `setup` bridge; in a browser it says so and offers the agent and terminal paths.
 * `pack` (Use this pack): the folder pick starts the folder's interview from that pack.
 */
export function NewFactorySheet({ onClose, setup, pack }: { onClose: () => void; setup?: SetupBridge; pack?: { id: string; name: string } }) {
  if (setup) return <SetupWizard {...setup} pack={pack} onClose={onClose} />;
  return (
    <WizardModal title={SETUP_COPY.modalTitle} onClose={onClose}>
      <p className="m-0 text-label text-ink-2">{SETUP_COPY.browserOnly}</p>
      <OtherWays />
    </WizardModal>
  );
}
