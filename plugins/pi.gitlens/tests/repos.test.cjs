
const test = require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs/promises"), path=require("node:path"), os=require("node:os");
const {execFileSync}=require("node:child_process");
const r=require("../repos");
test("discover two repositories, select independently, reject stale context and escape",async(t)=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),"gitlens-multi-"));
 t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const base=path.join(tmp,"workspace");await fs.mkdir(base);
 for(const name of ["alpha","beta"]){const p=path.join(base,name);await fs.mkdir(p);execFileSync("git",["-C",p,"init","-q"]);}
 const outside=path.join(tmp,"outside");await fs.mkdir(outside);execFileSync("git",["-C",outside,"init","-q"]);
 await fs.mkdir(path.join(base,"plain"));
 const ctx=await r.context({path:base,name:"workspace"},{sessionId:"conversation-a",projectPath:base});
 const initial=await r.state(ctx,true);assert.equal(initial.repoRoot,null);assert.deepEqual(initial.repos.map(x=>path.basename(x)),["alpha","beta"]);
 const a=await r.select(ctx,"alpha");assert.equal(path.basename(a.repoRoot),"alpha");
 assert.equal((await r.current(ctx,a.repoRoot,a.workspaceKey)).root,a.repoRoot);
 const b=await r.select(ctx,"beta");assert.equal(path.basename(b.repoRoot),"beta");
 await assert.rejects(r.current(ctx,a.repoRoot,a.workspaceKey),/changed/);
 await assert.rejects(r.select(ctx,outside),/within/);
 await assert.rejects(r.select(ctx,"plain"));
 try{await fs.symlink(outside,path.join(base,"linked"),process.platform==="win32"?"junction":"dir");await assert.rejects(r.select(ctx,"linked"),/within/);}catch(e){if(e.code!=="EPERM"&&e.code!=="EACCES")throw e;}
 assert.equal((await r.state(ctx)).repoRoot,b.repoRoot);
 const ctx2=await r.context({path:base,name:"workspace"},{sessionId:"conversation-b",projectPath:base});
 assert.equal((await r.state(ctx2)).repoRoot,null);
 const c=await r.select(ctx2,"alpha");assert.equal(path.basename(c.repoRoot),"alpha");
 assert.equal((await r.state(ctx)).repoRoot,b.repoRoot);
 await assert.rejects(r.current(ctx2,b.repoRoot,b.workspaceKey),/changed/);
 assert.equal((await r.state(ctx2)).repoRoot,c.repoRoot);
 assert.equal(await r.context({path:base},{sessionId:"conversation-c",projectPath:outside}),null);
 let sessionId="host-A";global.pi={workspace:{get:async()=>({path:base,name:"workspace"})},session:{getActive:async()=>({sessionId,projectPath:base})}};
 const main=require("../main"); const aState=await main.onPanelInvoke("git.state");const aBound=await main.onPanelInvoke("git.select",{path:"alpha",workspaceKey:aState.workspaceKey});
 sessionId="host-B";const bState=await main.onPanelInvoke("git.state");assert.equal(bState.repoRoot,null);const bBound=await main.onPanelInvoke("git.select",{path:"beta",workspaceKey:bState.workspaceKey});
 await assert.rejects(main.onPanelInvoke("git.status",{repoRoot:aBound.repoRoot,workspaceKey:aBound.workspaceKey}),/changed/);
 await assert.rejects(main.onPanelInvoke("git.select",{path:"alpha",workspaceKey:aBound.workspaceKey}),/changed/);
 sessionId="host-A";assert.equal((await main.onPanelInvoke("git.state")).repoRoot,aBound.repoRoot);
 assert.equal((await main.onPanelInvoke("git.status",{repoRoot:aBound.repoRoot,workspaceKey:aBound.workspaceKey})).repo,aBound.repoRoot);
 sessionId="host-B";assert.equal((await main.onPanelInvoke("git.state")).repoRoot,bBound.repoRoot);
});
