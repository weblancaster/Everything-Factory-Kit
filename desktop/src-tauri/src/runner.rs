use std::collections::HashMap;
use std::io::Write;
use std::process::{Command, Stdio};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandSpec {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    /// Body written to the child's stdin (routine files); `None` leaves stdin closed.
    pub stdin: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandOutput {
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

pub trait CommandRunner: Send + Sync {
    fn run(&self, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<CommandOutput, String>;
}

#[derive(Default)]
pub struct StdCommandRunner;

impl CommandRunner for StdCommandRunner {
    fn run(&self, spec: &CommandSpec, env: &HashMap<String, String>) -> Result<CommandOutput, String> {
        if spec.argv.is_empty() {
            return Err("empty argv".to_string());
        }
        let mut cmd = Command::new(&spec.argv[0]);
        cmd.args(spec.argv.iter().skip(1));
        if let Some(cwd) = &spec.cwd {
            cmd.current_dir(cwd);
        }
        for (k, v) in env {
            cmd.env(k, v);
        }
        let out = match &spec.stdin {
            None => cmd.output().map_err(|err| err.to_string())?,
            Some(body) => {
                let mut child = cmd
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .map_err(|err| err.to_string())?;
                if let Some(mut pipe) = child.stdin.take() {
                    // A child that exits early closes the pipe; its exit status carries the error.
                    let _ = pipe.write_all(body.as_bytes());
                }
                child.wait_with_output().map_err(|err| err.to_string())?
            }
        };
        Ok(CommandOutput {
            status: out.status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&out.stdout).to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).to_string(),
        })
    }
}
