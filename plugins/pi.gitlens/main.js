"use strict";

/**
 * Git Lens — PI-Desktop plugin entry.
 *
 * Plugin id : io.github.zhanxuan01qaq.gitlens-multirepo
 * Commands  : gitlens-multirepo.open / gitlens-multirepo.openHistory / gitlens-multirepo.openChanges /
 *             gitlens-multirepo.openBranches / gitlens-multirepo.openBlame
 * Panel channels: git.state / git.status / git.log / git.show / git.diff /
 *             git.blame / git.branch / git.commit / git.stash
 *
 * Design notes
 * - All git access goes through ./git.js: execFile("git", [...]) with
 *   argument arrays, `-C <repoRoot>`, no shell, no string interpolation.
 * - The repository root is always resolved from pi.workspace.get() via
 *   `git rev-parse --show-toplevel`, so the plugin can never run git against a
 *   directory the user did not open.
 * - Handlers are for the work-panel view only. Nothing is registered as an
 *   agent tool; the AI does not get git_status / git_commit / etc.
 *
 * Permissions
 * - ui.view: the work-panel view (contributes.views, no detached window)
 */

const {
  LOG_FORMAT,
  runGit,
  resolveRepoRoot,
  isSafeRelativePath,
  isSafeRef,
  isSafeBranchName,
  parseStatusPorcelain,
  parseLogRecords,
  parseNameStatus,
  parseNumstat,
  parseBlameLinePorcelain,
  parseBranchList,
  parseStashList,
} = require("./git");

const repos = require("./repos");
const {AsyncLocalStorage}=require("node:async_hooks");
const operation=new AsyncLocalStorage();
const VIEWS = ["overview", "history", "diff", "branches", "blame"];
const MAX_TOOL_PATCH_CHARS = 120_000;
const MAX_TOOL_ENTRIES = 1_000;
const MAX_BLAME_LINES = 2_000;

const VIEW_LABELS = {
  en: {
    overview: "Overview",
    history: "History",
    diff: "Changes",
    branches: "Branches",
    blame: "Blame",
  },
  "zh-CN": {
    overview: "概览",
    history: "历史",
    diff: "改动",
    branches: "分支",
    blame: "追溯",
  },
};

function isZhLocale(locale) {
  return String(locale || "").toLowerCase().startsWith("zh");
}

async function hostLocale() {
  try {
    if (typeof pi.app?.getLocale === "function") {
      return await pi.app.getLocale();
    }
  } catch {
    /* older hosts */
  }
  return "en";
}

function appearanceBase(appearance) {
  if (!appearance || typeof appearance !== "object") return "system";
  if (appearance.base === "light" || appearance.base === "dark") return appearance.base;
  if (appearance.theme === "light" || appearance.theme === "dark") return appearance.theme;
  return "system";
}

function flattenAppearance(appearance, locale) {
  const pluginTheme =
    appearance && appearance.pluginTheme && typeof appearance.pluginTheme === "object"
      ? appearance.pluginTheme
      : null;
  const base = appearanceBase(appearance);
  return {
    theme: (appearance && appearance.theme) || base,
    base,
    locale: (appearance && appearance.locale) || locale || "en",
    pluginTheme,
    pluginThemeCss:
      (appearance && appearance.pluginThemeCss) || (pluginTheme && pluginTheme.css) || null,
  };
}

/**
 * Work-panel views have no host push channel (`appearance:changed` never
 * arrives). The renderer adapter polls `app.getAppearance`, which lands here.
 */
async function readAppearance() {
  const locale = await hostLocale();
  try {
    if (typeof pi.app?.getAppearance === "function") {
      const appearance = await pi.app.getAppearance();
      if (appearance && typeof appearance === "object") {
        const flat = flattenAppearance(appearance, locale);
        if (flat.base === "light" || flat.base === "dark") return flat;
      }
    }
  } catch {
    /* older hosts: keep the last app theme in the renderer */
  }
  return null;
}

function viewLabel(view, locale) {
  const table = isZhLocale(locale) ? VIEW_LABELS["zh-CN"] : VIEW_LABELS.en;
  return table[view] || view;
}

/** Where a command asked the panel to land; consumed by the panel via git.state. */
let panelState = null;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function truncateText(text, limit = MAX_TOOL_PATCH_CHARS) {
  const value = String(text || "");
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [truncated ${value.length - limit} characters]`;
}

function truncateEntries(list, limit = MAX_TOOL_ENTRIES) {
  if (list.length <= limit) return { entries: list, truncated: false };
  return { entries: list.slice(0, limit), truncated: true };
}

function requireRepoPath(value) {
  const rel = String(value ?? "");
  if (!rel || !isSafeRelativePath(rel)) {
    throw fail(
      "INVALID_ARGUMENT",
      "path must be a non-empty repository-relative path (no absolute paths, no '..' escapes)",
    );
  }
  return rel;
}

function requireRef(value, label = "ref") {
  const ref = String(value ?? "");
  if (!isSafeRef(ref)) {
    throw fail(
      "INVALID_ARGUMENT",
      `${label} must be a safe ref expression (e.g. HEAD, a sha, a branch name); got "${ref}"`,
    );
  }
  return ref;
}

function requireBranchName(value) {
  const name = String(value ?? "");
  if (!isSafeBranchName(name)) {
    throw fail(
      "INVALID_ARGUMENT",
      `branch name must be a safe git ref name (alphanumeric start, only [A-Za-z0-9._/-]); got "${name}"`,
    );
  }
  return name;
}

async function readRepoContext(){
 const before=await pi.session.getActive();
 if(!before)return null;
 const workspace=await pi.workspace.get();
 const after=await pi.session.getActive();
 if(before.sessionId!==after?.sessionId||before.projectPath!==after?.projectPath)throw Error("Conversation changed. Try again.");
 return repos.context(workspace,after);
}
async function getRepoContext(){
 const expected=operation.getStore();
 const ctx=await readRepoContext();
 const result=await repos.current(ctx,expected?.repoRoot,expected?.workspaceKey);
 const latest=await readRepoContext();
 if(latest?.key!==ctx?.key)throw Error("Conversation changed. Try again.");
 return result;
}

function mergeCounts(nameStatus, numstat) {
  const byPath = new Map();
  for (const file of numstat) byPath.set(file.path, file);
  return nameStatus.map((file) => {
    const counts = byPath.get(file.path);
    return {
      ...file,
      additions: counts ? counts.additions : null,
      deletions: counts ? counts.deletions : null,
      binary: counts ? counts.binary : false,
    };
  });
}

async function stashListFor(root) {
  return parseStashList(
    await runGit(root, ["stash", "list", "--format=%gd%x1f%gs%x1e"]),
  );
}

// ---------------------------------------------------------------------------
// panel git handlers
// ---------------------------------------------------------------------------


const statusCache=new Map();
const STATUS_TTL=3000;
async function cachedStatus(ctx,root,rel){
 if(!ctx||!root||await repos.bound(ctx)!==root)throw Error("Repository changed. Refresh Git view.");
 const key=JSON.stringify([ctx.key,root,rel||null]),existing=statusCache.get(key),now=Date.now();
 if(existing&&(!existing.done||now-existing.at<STATUS_TTL))return existing.promise;
 const entry={at:now,done:false};
 entry.promise=(async()=>{
  const result=await repos.current(ctx,root,ctx.key);
  if((await readRepoContext())?.key!==ctx.key)throw Error("Conversation changed. Try again.");
  const args=["status","--porcelain=v1","-b","--untracked-files=all"];
  if(rel)args.push("--",rel);
  const status=parseStatusPorcelain(await runGit(result.root,args));
  if((await readRepoContext())?.key!==ctx.key||await repos.bound(ctx)!==root)throw Error("Conversation changed. Try again.");
  const counts={staged:status.staged.length,unstaged:status.unstaged.length,untracked:status.untracked.length,conflicts:status.conflicts.length};
  return {ok:true,repo:root,workspace:ctx.workspace.path,branch:status.branch,upstream:status.upstream,ahead:status.ahead,behind:status.behind,gone:status.gone,counts,staged:truncateEntries(status.staged).entries,unstaged:truncateEntries(status.unstaged).entries,untracked:truncateEntries(status.untracked).entries,conflicts:truncateEntries(status.conflicts).entries,truncated:counts.staged+counts.unstaged+counts.untracked>MAX_TOOL_ENTRIES};
 })();
 if(statusCache.size>=32)statusCache.delete(statusCache.keys().next().value);
 statusCache.set(key,entry);
 try{return await entry.promise;}catch(error){if(statusCache.get(key)===entry)statusCache.delete(key);throw error;}finally{entry.done=true;entry.at=Date.now();}
}
async function toolStatus(args){
 const expected=operation.getStore(),ctx=await readRepoContext();
 if(!ctx||ctx.key!==expected?.workspaceKey)throw Error("Conversation changed. Try again.");
 const result=await cachedStatus(ctx,expected?.repoRoot,args?.path?requireRepoPath(args.path):null);
 if((await readRepoContext())?.key!==ctx.key||await repos.bound(ctx)!==expected.repoRoot)throw Error("Repository changed. Refresh Git view.");
 return result;
}
async function onRendererCall(method,args){
 if(method!=="gitSummary")throw Error("Unsupported renderer method");
 const ctx=await readRepoContext();
 if(!ctx||ctx.sessionId!==args?.sessionId)return {state:"unavailable",sessionId:args?.sessionId};
 const root=await repos.summarySelection(ctx);
 if(!root)return {state:"unbound",sessionId:ctx.sessionId};
 const status=await cachedStatus(ctx,root,null);
 if((await readRepoContext())?.key!==ctx.key||await repos.bound(ctx)!==root)return {state:"unavailable",sessionId:ctx.sessionId};
 const basename=require("node:path").basename(root), groups={};
 for(const group of ["staged","unstaged","untracked","conflicts"])groups[group]={count:status.counts[group],files:status[group].slice(0,5).map(x=>({path:String(x.path||"").slice(0,300),code:group==="untracked"?"??":group==="conflicts"?"U":String(group==="staged"?x.x:x.y).trim()}))};
 return {state:"ready",sessionId:ctx.sessionId,repo:basename,branch:status.branch||"HEAD",groups};
}
async function toolLog(args) {
  const { root } = await getRepoContext();
  const count = clampInt(args?.count, 1, 100, 20);
  const gitArgs = ["log", "--no-color", "-n", String(count)];
  if (args?.query) gitArgs.push("--grep", String(args.query), "-i");
  if (args?.author) gitArgs.push("--author", String(args.author), "-i");
  gitArgs.push(`--format=${LOG_FORMAT}`);
  const rel = args?.path ? requireRepoPath(args.path) : null;
  if (rel) gitArgs.push("--", rel);
  const records = parseLogRecords(await runGit(root, gitArgs));
  return { ok: true, repo: root, count: records.length, requested: count, commits: records };
}

async function toolShow(args) {
  const { root } = await getRepoContext();
  const ref = args?.ref ? requireRef(args.ref, "ref") : "HEAD";
  const wantPatch = args?.patch === true;
  const wantStat = args?.stat !== false;
  const rel = args?.path ? requireRepoPath(args.path) : null;

  const metaArgs = ["show", "--no-color", "--no-patch", `--format=${LOG_FORMAT}`, ref];
  const meta = parseLogRecords(await runGit(root, metaArgs))[0] || null;

  const nameArgs = ["show", "--no-color", "--format=", "--name-status", ref];
  if (rel) nameArgs.push("--", rel);
  const nameStatus = parseNameStatus(await runGit(root, nameArgs));

  let files = nameStatus;
  if (wantStat) {
    const numArgs = ["show", "--no-color", "--format=", "--numstat", ref];
    if (rel) numArgs.push("--", rel);
    files = mergeCounts(nameStatus, parseNumstat(await runGit(root, numArgs)));
  }

  let patch = null;
  if (wantPatch) {
    const patchArgs = ["show", "--no-color", "--format=", "--unified=3", ref];
    if (rel) patchArgs.push("--", rel);
    patch = truncateText(await runGit(root, patchArgs));
  }

  return {
    ok: true,
    repo: root,
    ref,
    commit: meta,
    files,
    patch,
  };
}

async function toolDiff(args) {
  const { root } = await getRepoContext();
  const base = args?.base ? requireRef(args.base, "base") : "HEAD";
  const target = args?.target !== undefined && String(args.target) !== ""
    ? requireRef(args.target, "target")
    : null;
  const wantPatch = args?.patch === true;
  const wantStat = args?.stat !== false;
  const rel = args?.path ? requireRepoPath(args.path) : null;
  const range = target ? [base, target] : [base];

  const nameArgs = ["diff", "--no-color", "--name-status", ...range];
  const numArgs = ["diff", "--no-color", "--numstat", ...range];
  if (rel) {
    nameArgs.push("--", rel);
    numArgs.push("--", rel);
  }
  const nameStatus = parseNameStatus(await runGit(root, nameArgs));
  const files = wantStat
    ? mergeCounts(nameStatus, parseNumstat(await runGit(root, numArgs)))
    : nameStatus;

  let patch = null;
  if (wantPatch) {
    const patchArgs = ["diff", "--no-color", "--unified=3", ...range];
    if (rel) patchArgs.push("--", rel);
    patch = truncateText(await runGit(root, patchArgs));
  }

  return {
    ok: true,
    repo: root,
    base,
    target,
    files,
    patch,
  };
}

async function toolBlame(args) {
  const { root } = await getRepoContext();
  const rel = requireRepoPath(args?.path);
  const startLine = clampInt(args?.startLine, 1, 1_000_000_000, 0);
  const endLine = clampInt(args?.endLine, 1, 1_000_000_000, 0);
  const limit = clampInt(args?.limit, 1, 5000, MAX_BLAME_LINES);

  const blameArgs = ["blame", "--line-porcelain"];
  if (startLine > 0) {
    blameArgs.push("-L", endLine > startLine ? `${startLine},${endLine}` : `${startLine},`);
  }
  blameArgs.push("--", rel);
  const records = parseBlameLinePorcelain(await runGit(root, blameArgs));
  const limited = records.slice(0, limit);
  return {
    ok: true,
    repo: root,
    path: rel,
    startLine: startLine > 0 ? startLine : 1,
    endLine: endLine > 0 ? endLine : records.length,
    lines: limited,
    totalLines: records.length,
    truncated: records.length > limit,
  };
}

async function toolBranch(args) {
  const { root } = await getRepoContext();
  const action = String(args?.action || "list");

  async function branchList() {
    const currentRaw = await runGit(root, ["symbolic-ref", "--short", "HEAD"]).catch(() => "");
    const list = parseBranchList(
      await runGit(root, [
        "for-each-ref",
        "refs/heads",
        "--format=%(refname:short)%00%(upstream:short)%00%(committerdate:iso8601)%00%(subject)",
      ]),
    );
    return { branches: list, current: currentRaw.trim() || null };
  }

  switch (action) {
    case "list": {
      const { branches, current } = await branchList();
      return { ok: true, repo: root, action, current, count: branches.length, branches };
    }
    case "create": {
      const name = requireBranchName(args?.name);
      const startPoint = args?.startPoint ? requireRef(args.startPoint, "startPoint") : null;
      const gitArgs = ["branch"];
      if (args?.force === true) gitArgs.push("--force");
      gitArgs.push(name);
      if (startPoint) gitArgs.push(startPoint);
      await runGit(root, gitArgs);
      const { branches } = await branchList();
      return { ok: true, repo: root, action, branch: name, message: `Created branch ${name}`, branches };
    }
    case "switch": {
      const name = requireBranchName(args?.name);
      await runGit(root, ["switch", name]);
      const { branches, current } = await branchList();
      return { ok: true, repo: root, action, branch: name, current, message: `Switched to branch ${name}`, branches };
    }
    case "delete": {
      const name = requireBranchName(args?.name);
      const gitArgs = ["branch", args?.force === true ? "-D" : "-d", name];
      await runGit(root, gitArgs);
      const { branches } = await branchList();
      return { ok: true, repo: root, action, branch: name, message: `Deleted branch ${name}`, branches };
    }
    default:
      throw fail("INVALID_ARGUMENT", `unknown git_branch action: ${action}`);
  }
}

async function toolCommit(args) {
  const { root } = await getRepoContext();
  const message = String(args?.message ?? "").trim();
  if (!message) throw fail("INVALID_ARGUMENT", "message is required for git_commit");
  if (message.length > 5000) throw fail("INVALID_ARGUMENT", "message is too long (max 5000 characters)");
  const amend = args?.amend === true;
  const stage = args?.stage;

  if (stage === "all" || stage === undefined) {
    await runGit(root, ["add", "-A"]);
  } else if (stage === "tracked") {
    await runGit(root, ["add", "-u"]);
  } else if (Array.isArray(stage)) {
    if (stage.length === 0) throw fail("INVALID_ARGUMENT", "stage array must not be empty");
    const paths = stage.map((item) => requireRepoPath(item));
    await runGit(root, ["add", "--", ...paths]);
  } else {
    throw fail("INVALID_ARGUMENT", 'stage must be "all", "tracked" or an array of paths');
  }

  const commitArgs = ["commit"];
  if (amend) commitArgs.push("--amend");
  commitArgs.push("-m", message);
  await runGit(root, commitArgs);

  const shortSha = String(await runGit(root, ["rev-parse", "--short", "HEAD"])).trim();
  const subject = String(await runGit(root, ["log", "-1", "--format=%s"])).trim();
  return {
    ok: true,
    repo: root,
    sha: shortSha,
    subject,
    amended: amend,
    message,
    status: await toolStatus({}),
  };
}

async function toolStash(args) {
  const { root } = await getRepoContext();
  const action = String(args?.action || "list");
  const index = clampInt(args?.index, 0, 10_000, 0);
  const stashRef = `stash@{${index}}`;

  switch (action) {
    case "list": {
      const stashes = await stashListFor(root);
      return { ok: true, repo: root, action, count: stashes.length, stashes };
    }
    case "push": {
      const before = (await stashListFor(root)).length;
      const pushArgs = ["stash", "push"];
      if (args?.includeUntracked === true) pushArgs.push("--include-untracked");
      const message = String(args?.message ?? "").trim();
      if (message) pushArgs.push("-m", message);
      await runGit(root, pushArgs);
      const stashes = await stashListFor(root);
      const created = stashes.length > before;
      return {
        ok: true,
        repo: root,
        action,
        created,
        message: created ? message || "Changes stashed" : "No local changes to stash (working tree is clean)",
        stashes,
      };
    }
    case "pop":
    case "drop": {
      await runGit(root, ["stash", action, stashRef]);
      const stashes = await stashListFor(root);
      return { ok: true, repo: root, action, index, stashRef, message: `${action} ${stashRef}`, stashes };
    }
    default:
      throw fail("INVALID_ARGUMENT", `unknown git_stash action: ${action}`);
  }
}

async function openPanelView(view, extra = {}) {
  const target = VIEWS.includes(view) ? view : "overview";
  panelState = {
    view: target,
    path: extra.path && isSafeRelativePath(extra.path) ? String(extra.path) : null,
    ref: extra.ref && isSafeRef(extra.ref) ? String(extra.ref) : null,
    openedAt: Date.now(),
  };
  // Git Lens only docks in the work panel (no detached window). The live view
  // polls git.state and switches pages when openedAt changes. There is no
  // plugin API to reveal a work-panel tab, so point the user at the switcher
  // when the view is not already on screen.
  const locale = await hostLocale();
  const zh = isZhLocale(locale);
  const page = viewLabel(target, locale);
  const toast = zh
    ? `Git Lens 只在右侧工作面板中打开。按 Mod+J，再选择 Git Lens（${page}）。`
    : `Git Lens lives in the work panel. Press Mod+J, then choose Git Lens (${page}).`;
  await pi.ui.showToast(toast, "info").catch(() => {});
  return {
    ok: true,
    view: target,
    note: zh
      ? `已请求在工作面板中打开 Git Lens 的「${page}」页。若未看到，请打开右侧工作面板（Mod+J）并选择 Git Lens。`
      : `Git Lens requested ${page} in the work panel. If it is not visible, open the right work panel (Mod+J) and choose Git Lens.`,
  };
}

// ---------------------------------------------------------------------------
// panel bridge (onPanelInvoke)
// ---------------------------------------------------------------------------

async function onPanelInvoke(channel,payload){
 const args=payload||{};
 if(channel==="git.state"||channel==="git.select"){
  const ctx=await readRepoContext();
  if(channel==="git.select"&&(!ctx||ctx.key!==args.workspaceKey))throw Error("Workspace changed");
  const result=channel==="git.select"?await repos.select(ctx,args.path):await repos.state(ctx,args.refresh===true);
  const latest=await readRepoContext();
  if(latest?.key!==ctx?.key)throw Error("Workspace changed");
  return {ok:true,...result,state:panelState,appearance:await readAppearance()};
 }
 return operation.run(args,async()=>{try{return await dispatch(channel,args);}finally{if(channel==="git.commit"||(["git.branch","git.stash"].includes(channel)&&args.action&&args.action!=="list"))statusCache.clear();}});
}
async function dispatch(channel,args){
 switch(channel){
    case "app.getAppearance":
      return readAppearance();
    case "git.status":
      return toolStatus(args);
    case "git.log":
      return toolLog(args);
    case "git.show":
      return toolShow(args);
    case "git.diff":
      return toolDiff(args);
    case "git.blame":
      return toolBlame(args);
    case "git.branch":
      return toolBranch(args);
    case "git.commit":
      return toolCommit(args);
    case "git.stash":
      return toolStash(args);
    default:
      throw new Error(`unsupported panel channel: ${channel}`);
  }
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

async function registerCommands() {
  const zh = isZhLocale(await hostLocale());
  const title = (en, cn) => (zh ? cn : en);
  await pi.commands.register({
    id: "gitlens-multirepo.open",
    title: title("Git Lens: Open", "Git Lens：打开"),
    keywords: ["git", "lens", "gitlens", "版本", "历史", "分支", "提交"],
    run: () => openPanelView("overview"),
  });
  await pi.commands.register({
    id: "gitlens-multirepo.openHistory",
    title: title("Git Lens: Open History", "Git Lens：打开历史"),
    keywords: ["git", "history", "log", "提交历史"],
    run: () => openPanelView("history"),
  });
  await pi.commands.register({
    id: "gitlens-multirepo.openChanges",
    title: title("Git Lens: Open Changes", "Git Lens：打开改动"),
    keywords: ["git", "diff", "changes", "改动", "差异"],
    run: () => openPanelView("diff"),
  });
  await pi.commands.register({
    id: "gitlens-multirepo.openBranches",
    title: title("Git Lens: Open Branches", "Git Lens：打开分支"),
    keywords: ["git", "branch", "分支"],
    run: () => openPanelView("branches"),
  });
  await pi.commands.register({
    id: "gitlens-multirepo.openBlame",
    title: title("Git Lens: Open Blame", "Git Lens：打开追溯"),
    keywords: ["git", "blame", "逐行"],
    run: () => openPanelView("blame"),
  });
}

async function onLoad() {
  await registerCommands();
}

async function onUnload() {
  const commands = [
    "gitlens-multirepo.open",
    "gitlens-multirepo.openHistory",
    "gitlens-multirepo.openChanges",
    "gitlens-multirepo.openBranches",
    "gitlens-multirepo.openBlame",
  ];
  await Promise.all(commands.map((id) => pi.commands.unregister(id).catch(() => {})));
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  onRendererCall,
  __test: { readAppearance, flattenAppearance, appearanceBase },
};
