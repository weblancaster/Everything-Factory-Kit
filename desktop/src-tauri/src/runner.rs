use std::collections::HashMap;
use std::process::Command;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandSpec {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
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
        let out = cmd.output().map_err(|err| err.to_string())?;
        Ok(CommandOutput {
            status: out.status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&out.stdout).to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).to_string(),
        })
    }
}
