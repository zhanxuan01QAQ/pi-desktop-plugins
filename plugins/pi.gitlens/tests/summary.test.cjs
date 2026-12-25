
const assert=require("node:assert/strict"), fs=require("node:fs/promises"), path=require("node:path"), os=require("node:os"), {execFileSync}=require("node:child_process"), test=require("node:test");
test("shared summary status, branch, status letters, stale session, local persistence",async t=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),"gitlens-summary-"));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const base=path.join(tmp,"project"),data=path.join(tmp,"plugin-owned");await fs.mkdir(base);
 const a=path.join(base,"alpha"),b=path.join(base,"beta");await fs.mkdir(a);await fs.mkdir(b);
 function git(root,...args){return execFileSync("git",["-C",root,...args],{encoding:"utf8"});}
 for(const repo of [a,b]){git(repo,"init","-q","-b","main");await fs.writeFile(path.join(repo,"file.txt"),"base");git(repo,"add","file.txt");git(repo,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","initial");}
 await fs.writeFile(path.join(a,"file.txt"),"staged");git(a,"add","file.txt");await fs.writeFile(path.join(a,"file.txt"),"modified");await fs.writeFile(path.join(a,"new.txt"),"untracked");
 let sessionId="A";global.pi={workspace:{get:async()=>({path:base,name:"project"})},session:{getActive:async()=>({sessionId,projectPath:base})},plugin:{getDataPath:async()=>data}};
 const gitModule=require("../git");const original=gitModule.runGit;let statusCalls=0;gitModule.runGit=(root,args,opts)=>{if(args[0]==="status")statusCalls++;return original(root,args,opts);};
 const main=require("../main");
 const state=await main.onPanelInvoke("git.state");const selected=await main.onPanelInvoke("git.select",{workspaceKey:state.workspaceKey,path:a});
 const [summary,panel]=await Promise.all([main.onRendererCall("gitSummary",{sessionId:"A"}),main.onPanelInvoke("git.status",{workspaceKey:selected.workspaceKey,repoRoot:selected.repoRoot})]);
 assert.equal(statusCalls,1);assert.equal(summary.branch,"main");assert.equal(summary.groups.staged.count,1);assert.equal(summary.groups.unstaged.count,1);assert.equal(summary.groups.untracked.files[0].code,"??");assert.equal(panel.counts.untracked,1);
 sessionId="B";assert.equal((await main.onRendererCall("gitSummary",{sessionId:"A"})).state,"unavailable");assert.equal((await main.onRendererCall("gitSummary",{sessionId:"B"})).state,"unbound");
 const bState=await main.onPanelInvoke("git.state");await main.onPanelInvoke("git.select",{workspaceKey:bState.workspaceKey,path:b});assert.equal((await main.onRendererCall("gitSummary",{sessionId:"B"})).repo,"beta");
 const stored=JSON.parse(await fs.readFile(path.join(data,"repo-bindings.json"),"utf8"));assert.equal(stored.length,2);
 sessionId="A";assert.equal((await main.onRendererCall("gitSummary",{sessionId:"A"})).repo,"alpha");
});
