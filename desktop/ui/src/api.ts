import { invoke } from "@tauri-apps/api/core";

export type ApiError = { code: string; message: string };

export type FactoryRow = {
  id: string;
  name: string;
  root: string;
  watch_port: number;
  running: boolean;
  missing: boolean;
  valid: boolean;
};

export type FactoriesResponse = {
  factories: FactoryRow[];
  factories_path: string;
};

export type DaemonStatus = {
  running: boolean;
  last_tick_at: string;
  interval_sec?: number;
};

export type UpdateCheckResult = {
  current: { build_num: number; sha: string };
  available: null | { build_num: number; sha: string; published_at: string };
};

export type UpdateApplyResult = {
  applied_build: number;
  restarted: string[];
  deferred: string[];
  warnings: Array<{ step: number; code: string; message: string }>;
};

export interface Api {
  install_self(): Promise<{ path: string; version: string; sha256: string; changed: boolean; on_path: boolean; quarantined: boolean }>;
  guide(harness: string): Promise<string>;
  factories(): Promise<FactoriesResponse>;
  daemon_status(id: string): Promise<DaemonStatus>;
  daemon_install(id: string): Promise<{ ok: boolean }>;
  watch_start(id: string): Promise<{ port: number }>;
  watch_stop(id: string): Promise<{ ok: boolean }>;
  reassign_port(id: string): Promise<{ ok: boolean; id?: string; watch_port?: number }>;
  update_check(): Promise<UpdateCheckResult>;
  update_apply(): Promise<UpdateApplyResult>;
}

export const tauriApi: Api = {
  install_self: () => invoke("install_self"),
  guide: (harness) => invoke("guide", { harness }),
  factories: () => invoke("factories"),
  daemon_status: (id) => invoke("daemon_status", { id }),
  daemon_install: (id) => invoke("daemon_install", { id }),
  watch_start: (id) => invoke("watch_start", { id }),
  watch_stop: (id) => invoke("watch_stop", { id }),
  reassign_port: (id) => invoke("reassign_port", { id }),
  update_check: () => invoke("update_check"),
  update_apply: () => invoke("update_apply"),
};
