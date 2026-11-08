# Install and set up Everything Factory Kit for this user

Follow these steps exactly. Talk to the user in plain language. Do the work yourself.

## 1) Detect platform and choose the correct download file

Pick exactly one file name:

- `efk-darwin-arm64`
- `efk-darwin-x64`
- `efk-linux-x64`
- `efk-linux-arm64`
- `efk-windows-x64.exe`

## 2) Download the binary to the user-local path

- macOS/Linux destination: `~/.efk/bin/efk`
- Windows destination: `%LOCALAPPDATA%\efk\bin\efk.exe`

Create the parent folder first.

Use a download command that fails on non-200:

- macOS/Linux: `curl -fsSL -o <full path> https://everythingfactory.io/download/<name>`
- Windows PowerShell: `Invoke-WebRequest -Uri "https://everythingfactory.io/download/<name>" -OutFile "<full path>" -ErrorAction Stop`

If the HTTP response is 404, tell the user exactly:

`EFK downloads are coming soon. I'll let you know when it's ready.`

Then stop.

If the download fails because network access is blocked, tell the user the AI sandbox blocks downloads and they need to allow network access, then stop.

On macOS/Linux, run `chmod +x <full path>`.

If macOS blocks opening the binary, explain: System Settings → Privacy & Security → Open Anyway.
If Windows SmartScreen warns, explain: More info → Run anyway.

## 3) Verify install

Run:

- macOS/Linux: `<full path> --version`
- Windows: `"<full path>" --version`

Never edit PATH. Always call the full path to `efk`.

## 4) Create a factory workspace in the home folder

Ask for a factory name in plain words.

Create the folder in:

- macOS/Linux: `~/EFK/<name>`
- Windows: `%USERPROFILE%\EFK\<name>`

Do not use Documents.

## 5) Initialize from the built-in guide and example

Inside the new folder:

1. Run `efk guide` and follow it.
2. Interview the user in plain words only. Never show YAML.
3. Use `approval: chat`.
4. Start from a non-software example: `efk init --example content-marketing` (or `research-report`).

## 6) Plan approval (chat mode only)

When the plan is ready, explain it in plain words and ask:

`Start this?`

Only if the user gives a clear yes, run:

`efk approve <plan> --by-chat --quote "<their exact words>"`

## 7) Run one smoke task in pull mode

Do the task yourself:

1. `efk next --role <produce role> --json`
2. Complete the task work.
3. `efk submit <run_id>`
4. `efk next --role <check role> --json`
5. Complete the check/review work.
6. `efk submit <run_id>`

Show the user the result.

## 8) Start watch view if possible

Run `efk watch` in the background and give the user the local URL.
If the AI environment cannot run background processes, skip this step and tell the user.

## Hard rules

- Never write secrets to files.
- Never install other software (git, Bun, Node, package managers).
- Never use sudo or admin privileges.
