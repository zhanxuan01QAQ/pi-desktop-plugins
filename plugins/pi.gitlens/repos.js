
const fs = require("node:fs/promises");
const path = require("node:path");
const { resolveRepoRoot, runGit } = require("./git");
const skip = new Set(["node_modules",".git",".svn",".hg","dist","build","target","out","tmp","temp","vendor","venv"]);
const selected = new Map(), cache = new Map(), inspected = new Set();
let bindingLoad, bindingWrite=Promise.resolve();
async function loadBindings(){
 if(!bindingLoad)bindingLoad=(async()=>{try{const p=await global.pi?.plugin?.getDataPath?.();if(typeof p!=="string")return;const file=path.join(p,"repo-bindings.json");const stat=await fs.stat(file);if(stat.size>128000)return;const values=JSON.parse(await fs.readFile(file,"utf8"));if(Array.isArray(values))for(const pair of values.slice(-100)){if(Array.isArray(pair)&&typeof pair[0]==="string"&&typeof pair[1]==="string"&&pair[0].length<2048&&pair[1].length<2048)selected.set(pair[0],pair[1]);}}catch{}})();
 await bindingLoad;
}
async function saveBindings(){
 const entries=[...selected.entries()].slice(-100);
 bindingWrite=bindingWrite.catch(()=>{}).then(async()=>{const p=await global.pi?.plugin?.getDataPath?.();if(typeof p!=="string")return;await fs.mkdir(p,{recursive:true});const tmp=path.join(p,"repo-bindings.json.tmp");await fs.writeFile(tmp,JSON.stringify(entries),"utf8");await fs.rename(tmp,path.join(p,"repo-bindings.json"));});
 await bindingWrite;
}
function key(p){return process.platform === "win32" ? p.toLowerCase() : p;}
function inside(base,p){const r=path.relative(base,p);return !!p && !path.isAbsolute(r) && r!==".." && !r.startsWith(".."+path.sep);}
async function dir(p){const real=await fs.realpath(p);if(!(await fs.stat(real)).isDirectory())throw Error("Not a directory");return real;}
async function context(workspace,session){
 if(!workspace?.path||typeof session?.sessionId!=="string"||!session.sessionId||typeof session.projectPath!=="string"||!session.projectPath)return null;
 const base=await dir(workspace.path), project=await dir(session.projectPath);
 if(key(base)!==key(project))return null;
 const workspaceRoot=key(base);
 return {workspace,base,workspaceRoot,sessionId:session.sessionId,key:JSON.stringify([workspaceRoot,session.sessionId])};
}
async function validate(ctx,candidate){
 if (!ctx || typeof candidate!=="string" || !candidate.trim())throw Error("Choose a repository");
 const root=await dir(path.resolve(ctx.base,candidate));
 if(!inside(ctx.base,root))throw Error("Repository must be within current workspace");
 const marker=await fs.realpath(path.join(root,".git"));
 if(!inside(ctx.base,marker))throw Error("Git metadata outside workspace");
 const markerStat=await fs.stat(marker);
 let metadata=marker;
 if(markerStat.isFile()){
  if(markerStat.size>4096)throw Error("Invalid Git metadata");
  const line=(await fs.readFile(marker,"utf8")).trim();
  if(!line.startsWith("gitdir: "))throw Error("Invalid Git metadata");
  metadata=await dir(path.resolve(root,line.slice(8)));
  if(!inside(ctx.base,metadata))throw Error("Git metadata outside workspace");
 }
 const commonFile=path.join(metadata,"commondir");
 const common=await fs.lstat(commonFile).catch(()=>null);
 if(common){
  const commonReal=await fs.realpath(commonFile);
  if(!inside(ctx.base,commonReal)||common.size>4096)throw Error("Git metadata outside workspace");
  const commonPath=await dir(path.resolve(metadata,(await fs.readFile(commonReal,"utf8")).trim()));
  if(!inside(ctx.base,commonPath))throw Error("Git metadata outside workspace");
 }
 const resolved=await resolveRepoRoot(root);
 if(!resolved || key(await dir(resolved))!==key(root))throw Error("Choose a Git repository root");
 for(const arg of ["--absolute-git-dir","--git-common-dir"]){
   const meta=(await runGit(root,["rev-parse","--path-format=absolute",arg])).trim();
   if(!inside(ctx.base,await dir(path.resolve(root,meta))))throw Error("Git metadata outside workspace");
 }
 return root;
}
async function discover(ctx,force){
 const old=cache.get(ctx.workspaceRoot);if(!force && old && Date.now()-old.at<30000)return old.promise;
 const promise=(async()=>{
  const found=[];
  async function add(p){try{await fs.lstat(path.join(p,".git"));const root=await validate(ctx,p);if(!found.some(x=>key(x)===key(root)))found.push(root);}catch{}}
  await add(ctx.base);
  let count=0;for await(const entry of await fs.opendir(ctx.base)){
   if(++count>100)break;
   if(!entry.isDirectory()||skip.has(entry.name.toLowerCase())||entry.name.startsWith("."))continue;
   const p=await dir(path.join(ctx.base,entry.name)).catch(()=>null);
   if(p&&inside(ctx.base,p))await add(p);
  }
  return found.sort((a,b)=>a.localeCompare(b));
 })();
 if(cache.size>=50)cache.delete(cache.keys().next().value);
 cache.set(ctx.workspaceRoot,{at:Date.now(),promise});try{return await promise;}catch(e){cache.delete(ctx.workspaceRoot);throw e;}
}
async function state(ctx,force=false){
 await loadBindings();
 if(!ctx)return {workspace:null,workspaceKey:null,repoRoot:null,repos:[]};
 const repos=[...await discover(ctx,force)];let root=selected.get(ctx.key);
 if(root)try{root=await dir(root);if(!inside(ctx.base,root))root=null;}catch{root=null;}
 if(!root)root=(repos.length===1?repos[0]:null);
 if(root){if(!repos.includes(root))repos.push(root);selected.set(ctx.key,root);}
 return {workspace:ctx.workspace,workspaceKey:ctx.key,repoRoot:root||null,repos};
}
async function select(ctx,candidate){await loadBindings();const root=await validate(ctx,candidate);if(selected.size>=100)selected.delete(selected.keys().next().value);selected.set(ctx.key,root);await saveBindings();return state(ctx);}
async function bound(ctx){await loadBindings();return ctx?selected.get(ctx.key)||null:null;}
async function summarySelection(ctx){if(!ctx)return null;let root=await bound(ctx);if(root)return root;if(inspected.has(ctx.key))return null;if(inspected.size>=100)inspected.delete(inspected.values().next().value);inspected.add(ctx.key);return (await state(ctx)).repoRoot;}
async function current(ctx,expectedRoot,expectedWorkspace){
 await loadBindings();
 if(!ctx||ctx.key!==expectedWorkspace||selected.get(ctx.key)!==expectedRoot||!expectedRoot)throw Error("Repository or workspace changed. Refresh Git view.");
 const root=await validate(ctx,expectedRoot);
 if(root!==expectedRoot||selected.get(ctx.key)!==expectedRoot)throw Error("Repository changed. Refresh Git view.");
 return {workspace:ctx.workspace,root};
}
module.exports={context,validate,discover,state,select,current,inside,bound,summarySelection};
