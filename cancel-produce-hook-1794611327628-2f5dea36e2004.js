
const fs=require('node:fs');
const path=require('node:path');
const run=(process.env.EFK_RUN_IDS||'').trim().split(/\s+/).filter(Boolean).at(-1)||'';
const pidPath=run?path.join(process.env.EFK_ARTIFACTS_ROOT,'..','runs',run,'worker.pid'):'';
const pidExists=pidPath?fs.existsSync(pidPath):false;
fs.writeFileSync("/Users/michaellancaster/Code/Everything-Factory-Kit/.worktrees/t_d65a5ec6/cancel-produce-hook-1794611327628-de458fe697cc8.json", JSON.stringify({run, pidExists}));
process.exit(0);
