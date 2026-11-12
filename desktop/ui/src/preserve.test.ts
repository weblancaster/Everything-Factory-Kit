import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dir;

const expectedUiTests: Record<string, string[]> = {
  "controller.test.ts": [
    "AC-9: happy path goes install to dashboard with exact API call sequence",
    "AC-10: install retry, port conflict recovery, stale banner, and 30 min timeout",
    "AC-11: factories list pill text and open disabled for missing/invalid",
  ],
  "prepare-sidecar.test.ts": ["AC-10: prepare-sidecar target map includes required OS/arch to Rust triples"],
  "screens.test.ts": [
    "AC-7: install-not-installed screen copy",
    "AC-7: install-installing screen copy",
    "AC-7: install-installed screen copy",
    "AC-7: install-failed screen copy",
    "AC-7: install-quarantined screen copy",
    "AC-7: connect-pick screen copy",
    "AC-7: connect-prompt screen copy",
    "AC-7: connect-copied screen copy",
    "AC-7: waiting screen copy",
    "AC-7: waiting-timeout screen copy",
    "AC-7: factory-not-running screen copy",
    "AC-7: factories-empty screen copy",
    "AC-7: factories-list screen copy",
    "AC-7: dashboard-loading screen copy",
    "AC-7: dashboard-live screen copy",
    "AC-7: dashboard-port-conflict screen copy",
    "AC-7: dashboard-watch-failed screen copy",
    "AC-7: dashboard-daemon-down screen copy",
    "AC-7: header copy",
    "AC-8: dynamic values are HTML escaped",
  ],
  "security.test.ts": ["AC-6: capabilities do not expose dashboard window label or remote URLs"],
  "state.test.ts": [
    "AC-5: new index entry transitions to Factory found",
    "AC-5: running false transitions to Start daemon",
    "AC-5: stale heartbeat shows daemon-down banner",
    "AC-5: missing interval_sec falls back to 30",
    "AC-5: identity mismatch transitions to port-conflict",
    "AC-5: 30 minutes without a factory shows timeout help",
  ],
  "styles.test.ts": ["AC-7: desktop CSS has no hex/rgb/hsl literals (excluding tokens.css)"],
  "wiring.test.ts": [
    "AC-1: no placeholder command return and all process commands use runner while watch_stop does not",
    "AC-6: tauri externalBin and api import boundaries",
    "AC-6b: all tauri commands are pub async fn and capability/build constraints remain",
  ],
};

const expectedRustTests = [
  "ac3_allow_list_has_exact_8_commands",
  "ac3_child_path_has_absolute_efk_bin_prefix_and_no_home_literal",
  "ac2_id_commands_resolve_factories_then_command_with_root_cwd",
  "ac2_non_json_stderr_maps_to_command_failed_tail_and_bad_json_parse_failed",
  "ac6c_json_stderr_envelope_passes_cli_code",
  "ac5_reaper_kills_only_matching_pid_and_start_time",
  "ac5_startup_reaps_only_watchers_json_records_and_clears_file",
  "ac5_watch_stop_kills_only_target_removes_record_and_makes_no_runner_calls",
  "ac10_platform_paths_and_path_source",
  "ac4_poll_identity_sends_host_header_and_accepts_matching_root",
  "ac4_poll_identity_returns_identity_mismatch_for_different_root",
  "ac4_poll_identity_accepts_symlinked_expected_root",
  "ac4_poll_identity_times_out_as_port_unreachable",
];

test("AC-18: preserve existing desktop test names and rust #[test] names", () => {
  for (const [file, names] of Object.entries(expectedUiTests)) {
    const body = readFileSync(join(here, file), "utf8");
    for (const name of names) {
      expect(body).toContain(`test("${name}"`);
    }
  }

  const rustLib = readFileSync(join(here, "..", "..", "src-tauri", "src", "lib.rs"), "utf8");
  const rustWatch = readFileSync(join(here, "..", "..", "src-tauri", "src", "watch.rs"), "utf8");
  const rustAll = `${rustLib}\n${rustWatch}`;
  for (const name of expectedRustTests) {
    expect(rustAll).toContain(`fn ${name}(`);
  }
});
