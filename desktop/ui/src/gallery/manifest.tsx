import type { ReactNode } from "react";
import { ArrowUpRight, Bell, Flag, FileText } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ds/Badge";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { IconButton } from "@/components/ds/IconButton";
import { ListRow } from "@/components/ds/ListRow";
import { Metric } from "@/components/ds/Metric";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { Stack } from "@/components/ds/Stack";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { StatusPill } from "@/components/ds/StatusPill";
import { Text } from "@/components/ds/Text";
import { STATUSES } from "@/components/ds/status";
import { LONG } from "./fixtures";

export type GalleryState = "default" | "disabled" | "loading" | "empty" | "error" | "overflow";
export type GalleryEntry = { id: string; component: string; variant: string; size: string; state: GalleryState; render: () => ReactNode };

const entry = (component: string, variant: string, size: string, state: GalleryState, render: () => ReactNode): GalleryEntry =>
  ({ id: `${component}/${variant}/${size}/${state}`, component, variant, size, state, render });

const VARIANTS: ButtonVariant[] = ["primary", "secondary", "ghost", "danger"];
const SIZES: ButtonSize[] = ["sm", "md"];
const BUTTON_STATES = ["default", "disabled", "loading"] as const;
const TONES: BadgeTone[] = ["neutral", "accent", "accent-2", ...STATUSES];
const ROLES = ["display", "title", "heading", "body", "label", "caption"] as const;

/** Every primitive × variant × size × state shown in #gallery. */
export const GALLERY: GalleryEntry[] = [
  ...ROLES.map((r) => entry("Text", r, "-", "default", () => <Text role={r}>General overview</Text>)),
  entry("Text", "body", "-", "overflow", () => <Text truncate>{LONG}</Text>),
  entry("Stack", "row", "-", "default", () => <Stack direction="row" gap={2}><Badge>One</Badge><Badge>Two</Badge><Badge>Three</Badge></Stack>),
  ...SIZES.map((s) => entry("Spinner", "-", s, "default", () => <Spinner size={s} />)),
  ...STATUSES.map((st) => entry("StatusIcon", st, "-", "default", () => <StatusIcon status={st} />)),
  ...VARIANTS.flatMap((v) => SIZES.flatMap((s) => BUTTON_STATES.map((state) =>
    entry("Button", v, s, state, () => <Button variant={v} size={s} disabled={state === "disabled"} loading={state === "loading"} trailingIcon={v === "secondary" ? <ArrowUpRight aria-hidden="true" /> : undefined}>View report</Button>)))),
  ...SIZES.flatMap((s) => [
    entry("IconButton", "secondary", s, "default", () => <IconButton size={s} label="Flag" icon={<Flag />} />),
    entry("IconButton", "secondary", s, "disabled", () => <IconButton size={s} label="Flag" icon={<Flag />} disabled />),
  ]),
  entry("IconButton", "indicator", "md", "default", () => <IconButton label="Notifications" icon={<Bell />} indicator />),
  ...TONES.map((t) => entry("Badge", t, "-", "default", () => <Badge tone={t} dot={t !== "neutral"}>{t === "neutral" ? "32 total" : t}</Badge>)),
  entry("Badge", "neutral", "-", "overflow", () => <Badge>{LONG}</Badge>),
  ...STATUSES.map((st) => entry("StatusPill", st, "-", "default", () => <StatusPill status={st} />)),
  entry("Metric", "plain", "-", "default", () => <Metric label="Load" value={53.3} unit="kg" />),
  entry("Metric", "card", "-", "default", () => <Metric variant="card" label="Throughput" value={1850} fractionDigits={0} unit="rpm" />),
  entry("Metric", "plain", "-", "empty", () => <Metric label="Bore level" value={null} />),
  entry("Metric", "plain", "-", "loading", () => <Metric label="Peak temp" value={60.32} state="loading" />),
  entry("Metric", "plain", "-", "error", () => <Metric label="Peak temp" value={60.32} state="error" />),
  ...(["card", "panel", "glass"] as const).map((sf) => entry("Panel", sf, "-", "default", () =>
    <Panel surface={sf} title="Recent tasks" subtitle="Verified tasks across all factories" badge={<Badge>32 total</Badge>} actions={<Button size="sm">View</Button>}><Text tone="muted">Panel body</Text></Panel>)),
  entry("Panel", "card", "-", "overflow", () => <Panel title={LONG} subtitle={LONG} />),
  entry("ListRow", "-", "-", "default", () => <ul className="m-0 p-0"><ListRow media={<FileText aria-hidden="true" />} title="Add design atoms" subtitle="feat/desktop-design-atoms" trailing={<StatusIcon status="ok" />} /></ul>),
  entry("ListRow", "-", "-", "overflow", () => <ul className="m-0 p-0"><ListRow title={LONG} subtitle={LONG} trailing={<Badge tone="human">Awaiting review</Badge>} /></ul>),
  entry("EmptyState", "-", "-", "empty", () => <EmptyState title="No data yet" description="Tasks appear here once a factory runs." />),
  entry("EmptyState", "-", "-", "error", () => <EmptyState tone="error" title="Could not load tasks" action={<Button size="sm">Retry</Button>} />),
];
