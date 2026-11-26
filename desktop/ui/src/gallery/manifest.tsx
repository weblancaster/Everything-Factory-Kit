import type { ReactNode } from "react";
import { ArrowUpRight, Bell, Flag, FileText } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ds/Badge";
import { FactoryRow, type FactoryRowProps } from "@/components/ds/FactoryRow";
import { FactorySwitcher } from "@/components/ds/FactorySwitcher";
import { BrandMark } from "@/components/ds/BrandMark";
import { CopyButton } from "@/components/ds/CopyButton";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { IconButton } from "@/components/ds/IconButton";
import { ListRow } from "@/components/ds/ListRow";
import { MetricChart } from "@/components/ds/MetricChart";
import { StageRow } from "@/components/ds/StageRow";
import { Metric } from "@/components/ds/Metric";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { Stack } from "@/components/ds/Stack";
import { StatusIcon } from "@/components/ds/StatusIcon";
import { StatusPill } from "@/components/ds/StatusPill";
import { Text } from "@/components/ds/Text";
import { STATUSES } from "@/components/ds/status";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace";
import { LONG } from "./fixtures";

export type GalleryState = "default" | "disabled" | "loading" | "empty" | "error" | "overflow";
export type GalleryEntry = { id: string; component: string; variant: string; size: string; state: GalleryState; render: () => ReactNode };

const entry = (component: string, variant: string, size: string, state: GalleryState, render: () => ReactNode): GalleryEntry =>
  ({ id: `${component}/${variant}/${size}/${state}`, component, variant, size, state, render });

const VARIANTS: ButtonVariant[] = ["primary", "secondary", "ghost", "destructive", "destructive-outline"];
const SIZES: ButtonSize[] = ["sm", "md"];
const BUTTON_STATES = ["default", "disabled", "loading"] as const;
const TONES: BadgeTone[] = ["neutral", "accent", "accent-2", ...STATUSES];
const ROLES = ["display", "title", "heading", "body", "label", "caption"] as const;

/** Every primitive × variant × size × state shown in #gallery. */
const FROW: FactoryRowProps = { id: "efk", name: "Everything Factory Kit", root: "/Users/me/Code/Everything-Factory-Kit", kind: "ok", inFlight: 17, needsYou: 2, released: 15, daemon: "running", onOpen: () => undefined };
const frow = (p: Partial<FactoryRowProps>) => <ul className="m-0 p-0"><FactoryRow {...FROW} {...p} /></ul>;
const SWITCH_OPTS = [{ id: "efk", name: "Everything Factory Kit" }, { id: "site", name: "site" }, { id: "old", name: "old-repo", disabledReason: "Not a factory — run `efk init` in this folder" }];

/** Form primitives: label alongside, state flags (disabled / invalid) per field. */
const FIELD_STATES = [["default", {}], ["disabled", { disabled: true }], ["error", { "aria-invalid": true }]] as const;
const field = (name: string, id: string, control: (p: object) => ReactNode) => FIELD_STATES.map(([state, p]) =>
  entry(name, "-", "-", state, () => <div className="grid gap-1"><Label htmlFor={`${id}-${state}`}>Name</Label>{control({ id: `${id}-${state}`, ...p })}</div>));
const TOGGLES = (disabled: boolean) => <ToggleGroup type="single" defaultValue="a" disabled={disabled} aria-label="View"><ToggleGroupItem value="a">List</ToggleGroupItem><ToggleGroupItem value="b">Grid</ToggleGroupItem></ToggleGroup>;
const TRACE = (title: string) => (
  <Trace>
    <TraceLine><TraceIcon><StatusIcon status="ok" /></TraceIcon><TraceTitle>Picked up</TraceTitle><TraceDescription>waited 3m 00s</TraceDescription></TraceLine>
    <TraceCollapsible defaultOpen>
      <TraceCollapsibleTrigger><TraceLine status="running"><TraceIcon><StatusIcon status="running" /></TraceIcon><TraceTitle>{title}</TraceTitle><TraceDescription>4m 30s</TraceDescription></TraceLine></TraceCollapsibleTrigger>
      <TraceCollapsibleContent><p className="m-0 text-label text-ink-2">Step details open here.</p></TraceCollapsibleContent>
    </TraceCollapsible>
    <TraceLine status="error"><TraceIcon><StatusIcon status="bad" /></TraceIcon><TraceTitle>Gates failed</TraceTitle><TraceDescription>lint</TraceDescription></TraceLine>
    <TraceLine status="human"><TraceIcon><StatusIcon status="human" /></TraceIcon><TraceTitle>Ready to release</TraceTitle><TraceDescription>waiting for you</TraceDescription></TraceLine>
    <TraceLine status="pending"><TraceIcon><StatusIcon status="pending" /></TraceIcon><TraceTitle>Release</TraceTitle></TraceLine>
  </Trace>
);
const TABS = (disabled: boolean) => <Tabs defaultValue="a"><TabsList><TabsTrigger value="a" disabled={disabled}>Overview</TabsTrigger><TabsTrigger value="b" disabled={disabled}>Activity</TabsTrigger></TabsList></Tabs>;
const TABLE = (rows: string[]) => <Table><TableHeader><TableRow><TableHead>Task</TableHead><TableHead>Status</TableHead></TableRow></TableHeader><TableBody>{rows.length ? rows.map((r) => <TableRow key={r}><TableCell>{r}</TableCell><TableCell>ok</TableCell></TableRow>) : <TableRow><TableCell colSpan={2}>No rows yet</TableCell></TableRow>}</TableBody></Table>;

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
  entry("MetricChart", "running", "-", "default", () => <MetricChart label="In flight" tone="running" unit="tasks" value={17} series={[12, 14, 11, 15, 18, 16, 17]} delta={5} />),
  entry("MetricChart", "ok", "-", "default", () => <MetricChart label="Released (7d)" tone="ok" value={15} series={[1, 3, 2, 2, 4, 1, 2]} delta={1} />),
  entry("MetricChart", "accent-2", "-", "default", () => <MetricChart label="Pass rate" tone="accent-2" unit="%" deltaUnit="%" fractionDigits={1} value={92.4} series={[88, null, 91, 86, null, 92, 92.4]} delta={4.4} />),
  entry("MetricChart", "accent", "-", "default", () => <MetricChart label="Throughput" tone="accent" unit="/h" fractionDigits={1} value={6.4} series={[4, 4, 4, 4, 4, 4, 4]} delta={0} />),
  entry("MetricChart", "accent-2", "-", "empty", () => <MetricChart label="Pass rate" tone="accent-2" unit="%" fractionDigits={1} value={null} series={[null, null, null, null, null, null, null]} delta={null} />),
  entry("MetricChart", "running", "-", "loading", () => <MetricChart label="In flight" tone="running" value={null} series={[]} delta={null} loading />),
  entry("MetricChart", "running", "-", "overflow", () => <MetricChart label={LONG} tone="running" value={1234567890} series={[1, 1e9]} delta={1234567890} />),
  ...(["default", "muted", "running", "ok"] as const).map((t) => entry("StageRow", t, "-", "default", () =>
    <ol className="m-0 p-0"><StageRow id="queued" label="Queued" sublabel="approved, waiting" tone={t} count={6} items={[{ id: "self.t110", kind: "task", title: "Sidecar health check" }, { id: "self.t111", kind: "task", title: "Port reassign" }]} /></ol>)),
  entry("StageRow", "default", "-", "empty", () => <ol className="m-0 p-0"><StageRow id="blocked" label="Passed" sublabel="awaiting release" count={0} items={[]} /></ol>),
  entry("StageRow", "default", "-", "overflow", () => <ol className="m-0 p-0"><StageRow id="planning" label={LONG} sublabel={LONG} count={1234567} items={[{ id: "p", kind: "plan", title: LONG }]} /></ol>),
  entry("FactoryRow", "running", "-", "default", () => frow({})),
  entry("FactoryRow", "not_installed", "-", "default", () => frow({ id: "b", daemon: "not_installed", needsYou: 0 })),
  entry("FactoryRow", "stale", "-", "default", () => frow({ id: "s", kind: "stale", errorCode: "TIMEOUT", daemon: "installed" })),
  entry("FactoryRow", "-", "-", "loading", () => frow({ id: "l", kind: "loading", inFlight: null, needsYou: null, released: null, daemon: "checking" })),
  entry("FactoryRow", "-", "-", "error", () => frow({ id: "e", kind: "error", errorCode: "NOT_A_FACTORY", inFlight: null, needsYou: null, released: null, daemon: "unknown" })),
  entry("FactoryRow", "invalid", "-", "disabled", () => frow({ id: "i", kind: "invalid", name: "old-repo", inFlight: null, needsYou: null, released: null, daemon: null })),
  entry("FactoryRow", "missing", "-", "disabled", () => frow({ id: "m", kind: "missing", name: "gone", inFlight: null, needsYou: null, released: null, daemon: null })),
  entry("FactoryRow", "-", "-", "overflow", () => frow({ id: "o", name: LONG, root: LONG, inFlight: 1234567, needsYou: 1234567, released: 1234567 })),
  entry("CopyButton", "idle", "-", "default", () => <CopyButton text="efk init" what="command" />),
  entry("CopyButton", "copied", "-", "default", () => <CopyButton text="efk init" initialState="copied" />),
  entry("CopyButton", "failed", "-", "error", () => <CopyButton text="efk init" initialState="failed" />),
  entry("BrandMark", "-", "-", "default", () => <div className="w-48"><BrandMark /></div>),
  entry("FactorySwitcher", "closed", "-", "default", () => <FactorySwitcher current={SWITCH_OPTS[0]} options={SWITCH_OPTS} onSelect={() => undefined} onAll={() => undefined} />),
  entry("FactorySwitcher", "open", "-", "default", () => <div className="h-64"><FactorySwitcher current={SWITCH_OPTS[0]} options={SWITCH_OPTS} onSelect={() => undefined} onAll={() => undefined} defaultOpen /></div>),
  entry("FactorySwitcher", "-", "-", "overflow", () => <FactorySwitcher current={{ id: "o", name: LONG }} options={[{ id: "o", name: LONG }]} onSelect={() => undefined} onAll={() => undefined} />),
  entry("EmptyState", "-", "-", "empty", () => <EmptyState title="No data yet" description="Tasks appear here once a factory runs." />),
  entry("EmptyState", "-", "-", "error", () => <EmptyState tone="error" title="Could not load tasks" action={<Button size="sm">Retry</Button>} />),
  ...field("Input", "in", (p) => <Input placeholder="Name" {...p} />),
  ...field("Textarea", "ta", (p) => <Textarea placeholder="Notes" {...p} />),
  ...field("NativeSelect", "ns", (p) => <NativeSelect {...p}><option>One</option><option>Two</option></NativeSelect>),
  ...field("Checkbox", "cb", (p) => <Checkbox {...p} />),
  entry("ToggleGroup", "-", "-", "default", () => TOGGLES(false)),
  entry("ToggleGroup", "-", "-", "disabled", () => TOGGLES(true)),
  entry("Trace", "-", "-", "default", () => TRACE("Building")),
  entry("Trace", "-", "-", "overflow", () => TRACE(LONG)),
  entry("Tabs", "-", "-", "default", () => TABS(false)),
  entry("Tabs", "-", "-", "disabled", () => TABS(true)),
  entry("Table", "-", "-", "default", () => TABLE(["Sidecar health check", "Port reassign"])),
  entry("Table", "-", "-", "empty", () => TABLE([])),
  entry("Popover", "trigger", "-", "default", () => <Popover><PopoverTrigger asChild><Button variant="secondary" size="sm">Open</Button></PopoverTrigger></Popover>),
  entry("Popover", "trigger", "-", "disabled", () => <Popover><PopoverTrigger asChild><Button variant="secondary" size="sm" disabled>Open</Button></PopoverTrigger></Popover>),
];
