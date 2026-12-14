/** Called only after the exact detached child has emitted close. Parent exit alone is not tree exit. */
export async function drainDetachedProcess(pid:number|undefined):Promise<boolean>{
  if(!pid||process.platform==='win32')return false;
  const gone=()=>{try{process.kill(-pid,0);return false;}catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}};
  if(gone())return true;
  try{process.kill(-pid,'SIGTERM');}catch{}
  const until=Date.now()+2000;
  while(Date.now()<until){await new Promise(resolve=>setTimeout(resolve,25));if(gone())return true;}
  try{process.kill(-pid,'SIGKILL');}catch{}
  await new Promise(resolve=>setTimeout(resolve,25));return gone();
}
