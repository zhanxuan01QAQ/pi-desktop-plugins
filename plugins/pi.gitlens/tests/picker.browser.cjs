
const assert=require("node:assert/strict"), path=require("node:path"), fs=require("node:fs"), {pathToFileURL}=require("node:url");
const puppeteer=require(process.env.PUPPETEER_MODULE||"puppeteer");
const file=pathToFileURL(path.resolve(__dirname,"../renderer/index.html")).href;
(async()=>{
 const browser=await puppeteer.launch({headless:true,executablePath:process.env.CHROME_EXE||undefined,args:["--disable-gpu","--no-first-run"]});
 try {
  const page=await browser.newPage(); await page.setViewport({width:350,height:700});const errors=[];page.on("pageerror",e=>errors.push(e.message));
  await page.evaluateOnNewDocument(()=>{
   window.mockSession="A";window.mockTheme="dark";window.mockSelections={};window.mockCalls=[];
   const repos=["D:/workspace/alpha","D:/workspace/beta"];
   function current(){return {workspace:{path:"D:/workspace",name:"Workspace"},workspaceKey:'["D:/workspace","'+window.mockSession+'"]',repoRoot:window.mockSelections[window.mockSession]||null,repos,state:null,appearance:{base:window.mockTheme,theme:window.mockTheme,locale:"zh-CN"}};}
   window.pluginBridge={on:()=>{},invoke:async(ch,p={})=>{
    window.mockCalls.push([ch,p]);
    if(ch==="git.state")return current();
    if(ch==="app.getAppearance")return current().appearance;
    if(ch==="git.select"){if(p.workspaceKey!==current().workspaceKey)throw Error("Stale");window.mockSelections[window.mockSession]=p.path;return current();}
    if(ch==="git.status")return {branch:"main",staged:[],unstaged:[],untracked:[],conflicts:[]};
    if(ch==="git.log")return {commits:[]};
    return {};
   }};
  });
  await page.goto(file);await page.waitForFunction(()=>!document.querySelector("#repository-select").disabled);
  await page.click("#repository-select");await page.waitForSelector("#repository-options",{visible:true});
  const colors=async()=>page.evaluate(()=>{const list=getComputedStyle(document.querySelector("#repository-options")),option=getComputedStyle(document.querySelector(".repository-option"));return {bg:list.backgroundColor,fg:option.color};});
  function ratio({bg,fg}){const lum=c=>{const x=c.match(/\d+/g).slice(0,3).map(x=>Number(x)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);return .2126*x[0]+.7152*x[1]+.0722*x[2];};const a=lum(bg),b=lum(fg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);}
  const dark=await colors();assert(ratio(dark)>4.5);console.log("dark",dark,ratio(dark));
  if(process.env.SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,"gitlens-dark.png")});
  await page.keyboard.press("ArrowDown");await page.keyboard.press("Enter");
  await page.waitForFunction(()=>document.querySelector("#repository-label").textContent==="beta");
  assert.equal(await page.evaluate(()=>mockSelections.A),"D:/workspace/beta");
  await page.evaluate(()=>{window.mockSession="B";window.mockTheme="light";});
  await page.waitForFunction(()=>document.documentElement.dataset.theme==="light"&&document.querySelector("#repository-label").textContent!=="beta"&&!document.querySelector("#repository-select").disabled);
  await page.click("#repository-select");await page.waitForSelector("#repository-options",{visible:true});
  const light=await colors();assert(ratio(light)>4.5);console.log("light",light,ratio(light));
  if(process.env.SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.SCREENSHOT_DIR,"gitlens-light.png")});
  await page.keyboard.press("Escape");assert(await page.$eval("#repository-options",e=>e.hidden));
  await page.click("#repository-select");await page.click("#repository-options [role=option]:first-child");
  await page.waitForFunction(()=>document.querySelector("#repository-label").textContent==="alpha");
  assert.equal(await page.evaluate(()=>mockSelections.B),"D:/workspace/alpha");
  await page.click("#repository-select");await page.click("#repository-scan");assert(await page.$eval("#repository-options",e=>e.hidden));
  await page.evaluate(()=>{window.mockSession="A";});await page.waitForFunction(()=>document.querySelector("#repository-label").textContent==="beta");
  assert.equal(await page.$eval('#repository-options [aria-selected="true"]',e=>e.textContent.includes("beta")),true);
  assert.equal(errors.length,0,errors.join("; "));console.log("PASS keyboard, Escape, outside click, active choice, theme contrast, independent conversation restore");
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
