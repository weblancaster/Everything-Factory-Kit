
const fs=require('node:fs');
fs.writeFileSync("/Users/michaellancaster/Code/Everything-Factory-Kit/.worktrees/t_d65a5ec6/cancel-review-started-1794611333065-e2f5a3da2feaa.marker", '1');
process.on('SIGTERM', ()=>process.exit(0));
setTimeout(()=>process.exit(0), 60000);
