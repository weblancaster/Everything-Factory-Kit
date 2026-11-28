# Remote access: control factories from another computer

## What it does

`efk serve` lets the EFK desktop app on another computer show and control this computer's factories: the same screens and actions as the app here. The app builds each efk command as it does locally and sends it to `efk serve`, which checks it and runs this computer's efk. Nothing else on this computer is exposed: `efk serve` has two routes (`/v1/identity` and `/v1/run`), both behind a per-device token over TLS 1.3.

Hosts: Linux and macOS (`efk serve` refuses on Windows with `SERVE_UNSUPPORTED`). Clients: the desktop app on Linux, macOS or Windows.

**A paired device can run any command as your user on this computer.** Read [Security model](#security-model) before you pair one.

## Set up the EFK computer

1. Start the server, listening on an address the other computer can reach (default `127.0.0.1:7643`, this computer only):
   ```bash
   efk serve --listen 0.0.0.0:7643
   ```
   It prints `{"listening": "…", "fingerprint": "…", "dir": "…"}`, and a warning on stderr when the address is not loopback. State (certificate, key, paired devices) lives in `~/.efk/serve` (or `$EFK_SERVE_DIR`), mode 0700.
2. Pair each device, once, from another terminal on the EFK computer:
   ```bash
   efk serve pair --name laptop --address <this computer's VPN or LAN address>:7643
   ```
   It prints a `connection` line `efk://HOST:PORT?fp=…&token=…`. It is shown once; only a hash of the token is kept.
3. List paired devices with `efk serve clients`; cut one off with `efk serve revoke <device>` (effective at its next request, no restart).

## Connect the app

On the other computer, open the desktop app, click *Connection* in the sidebar, paste the `efk://…` line and click *Connect*. The sidebar then shows the EFK computer's name and a *Remote* badge; every screen and action runs there. *Disconnect* returns the app to this computer.

## Reaching it from anywhere

- Same network: use the EFK computer's host name or LAN IP as the address.
- Elsewhere: use a VPN such as Tailscale. Pair with the VPN address (`--address <tailnet-name>:7643`) and listen on the VPN address only (`efk serve --listen <tailscale-ip>:7643`), so the server is not reachable from the LAN or the internet.
- Router port-forwarding to the internet is not recommended: a leaked connection string gives anyone on the internet the ability to run any command as you.
- 10 failed sign-ins from one IP lock that IP out for the rest of the minute (`REMOTE_RATE_LIMITED`). Devices behind a shared NAT/CGNAT or VPN exit IP share one lockout window: 10 failures from another device behind it lock yours out for up to a minute.

## Keep it running

Linux, as a systemd user unit:

```ini
# ~/.config/systemd/user/efk-serve.service
[Unit]
Description=EFK remote access (efk serve)
[Service]
# A login shell gives efk serve your PATH; a daemon installed from the app inherits it, so it finds claude/hermes/gh.
ExecStart=/bin/sh -lc 'exec "$HOME/.efk/bin/efk" serve --listen <your Tailscale or LAN IP>:7643'
# In-flight commands may run 10 minutes; let a restart wait for them.
TimeoutStopSec=11min
Restart=on-failure
[Install]
WantedBy=default.target
```

then:

```bash
systemctl --user daemon-reload && systemctl --user enable --now efk-serve
```

macOS: run `efk serve --listen …` in a terminal (a launchd agent is a follow-up).

## Security model

**A paired device can run any command as your user on this computer.** It can do everything the app can, including approvals (recorded as `--via app`, i.e. your yes), and editing `efk.yaml` (role and gate commands) then applying it. The server additionally refuses verbs the app never sends, file paths in arguments, other factory directories and other efk binaries, but that does not limit what the config route allows.

- Any program running as you on a paired computer can read that computer's connection string (the app's `remote.json`) and use it. Any program running as you on the EFK computer (a worker included) can add its own device to `~/.efk/serve/clients.json`.
- Every request is logged on the host (stderr) with the device name and arguments, never the token or stdin: `journalctl --user -u efk-serve`. Commands run with `EFK_REMOTE_CLIENT=<device>` in their environment.
- The connection is TLS 1.3 with a self-signed certificate that the app pins by SHA-256 fingerprint; host names are not checked. A different certificate is refused (`REMOTE_FINGERPRINT_MISMATCH` in the app).
- Certificate reset: `rm -r ~/.efk/serve`; every device must pair again.
- Lost device: `efk serve revoke <name>`.
