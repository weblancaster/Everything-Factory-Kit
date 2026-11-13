
const fs=require('node:fs');
fs.writeFileSync("/Users/michaellancaster/Code/Everything-Factory-Kit/.worktrees/t_d65a5ec6/cancel-produce-started-1794611327628-63e26d02f00fb.marker", '1');
process.on('SIGTERM', ()=>process.exit(0));
setTimeout(()=>process.exit(0), 60000);
