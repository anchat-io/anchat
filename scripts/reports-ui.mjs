#!/usr/bin/env node
/**
 * reports-ui — the operator's local review page, `pnpm reports ui`.
 *
 *   <vault> run -- pnpm reports --deployment <name> ui
 *
 * Runs under the same vault run as `pnpm reports`: the admin key
 * (ORAMA_TOKEN) and the report key's seed (REPORT_KEY_SEED) reach this process
 * only. It listens on 127.0.0.1 alone, on a port the system draws, prints a URL
 * carrying a random one-time token and opens it. Every request must carry the
 * token; a Host that is not the loopback with this port, or an Origin that is not
 * the page's own, is refused (DNS rebinding); no CORS header is sent
 * (reports-ui-lib.cjs).
 *
 * Two tabs, one self-contained page (no CDN, no file):
 *   REPORTS  the reports, open first, with age and kind once opened; a report
 *            opened shows its kind, description, target (the name the reporter saw, as the seal
 *            names one, and the account id), its screenshots (data URLs, in the
 *            page's memory only), marked UNVERIFIED EVIDENCE, and the actions:
 *            Dismiss, Close as actioned (each with the reply to the reporter),
 *            Suspend account (reason preset from the kind, days, note), Lift,
 *            Take down public group (a group report).
 *   NOTICES  AnChat's notices (system-notice-admin, through system-notice-lib's
 *            own checks): the audience counted before publishing, `everyone`
 *            confirmed by typing it, the list, withdraw.
 *
 * Every action calls the admin functions the scripts call (namespace-admin.mjs).
 * Nothing is written to disk and nothing cached; decrypted reports live in this
 * process until it ends: Ctrl-C, or 60 minutes without a request.
 */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  changeSuspension,
  closeReport,
  countNoticeAudience,
  fetchSealedReport,
  findAccount,
  getReport,
  listNotices,
  listReports,
  publishNotice,
  takeDownGroup,
  withdrawNotice,
} from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const require = createRequire(import.meta.url);
const ui = require("./reports-ui-lib.cjs");
const seal = require("./report-seal-lib.cjs");
const noticeLib = require("./system-notice-lib.cjs");
const reportsLib = require("./reports-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const target = requireTarget(argv, "reports-ui", ROOT);

let key;
try {
  key = seal.reportKeyOf(seal.parseSeedHex(process.env.REPORT_KEY_SEED));
} catch (err) {
  console.error(`[reports-ui] ${err.message}; run it under infisical run — refusing`);
  process.exit(2);
}

const token = ui.newToken();
/** Opened reports, in this process only. */
const opened = new Map();

const send = (res, status, type, body) => {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
};
const json = (res, status, value) => send(res, status, "application/json", JSON.stringify(value));

async function bodyOf(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > ui.BODY_MAX) throw new Error("the request is too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

/** What the page is sent of an opened report: the reporter's id to read, never its nonce. */
const publicView = view => {
  const { reporter, ...rest } = view;
  return { ...rest, reporter_user_id: reporter.reporter_user_id };
};

async function openOne(reportId) {
  if (opened.has(reportId)) return publicView(opened.get(reportId));
  const { report } = getReport(ROOT, reportId);
  const sealed = await fetchSealedReport(target, report.sealed_file_id);
  const { header, screenshots } = seal.openReport(sealed, report, key);
  let suspension = null;
  if (header.target.kind === "user") {
    try {
      suspension = findAccount(ROOT, { user_id: header.target.user_id }).suspension;
    } catch (err) {
      suspension = { error: err.message };
    }
  }
  const view = {
    row: report,
    kind: header.kind,
    preset_reason: ui.presetReason(header.kind),
    description: header.description,
    target: header.target,
    made_at: header.made_at,
    suspension,
    // Kept in this process for a reply; never sent to the page.
    reporter: { reporter_user_id: header.reporter_user_id, reporter_nonce: header.reporter_nonce },
    screenshots: screenshots.map(
      s => `data:image/jpeg;base64,${Buffer.from(s).toString("base64")}`,
    ),
    unverified: true,
  };
  opened.set(reportId, view);
  return publicView(view);
}

async function act(body) {
  const view = typeof body?.report_id === "string" ? opened.get(body.report_id) : undefined;
  const call = ui.actionCall(body, randomUUID, view?.reporter);
  if (call.fn === "close") return closeReport(target, "reports-ui", ROOT, call.request);
  if (call.fn === "suspend") return changeSuspension(target, "reports-ui", ROOT, call.request);
  return takeDownGroup(target, "reports-ui", ROOT, call.request);
}

let idle = null;
const touch = () => {
  if (idle) clearTimeout(idle);
  idle = setTimeout(() => {
    console.log("[reports-ui] an hour without a request — stopping");
    process.exit(0);
  }, ui.IDLE_MS);
};

const server = createServer(async (req, res) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const route = ui.routeOf(req.method, url.pathname);
  const problem = ui.requestProblem({
    host: req.headers.host,
    origin: req.headers.origin,
    token: route === "page" ? url.searchParams.get("t") : req.headers[ui.TOKEN_HEADER],
    expected: token,
    port,
  });
  if (problem) return send(res, 403, "text/plain", "refused");
  if (!route) return send(res, 404, "text/plain", "no such route");
  touch();
  try {
    switch (route) {
      case "page":
        return send(
          res,
          200,
          "text/html; charset=utf-8",
          PAGE.replace("__NS__", `${target.network}/${target.namespace}`),
        );
      case "reports": {
        // The kind is inside the seal: shown once this process opened the report.
        const { reports } = listReports(ROOT, false);
        return json(res, 200, {
          reports: reports.map(r => ({ ...r, kind: opened.get(r.report_id)?.kind ?? null })),
        });
      }
      case "report":
        return json(res, 200, await openOne(reportsLib.reportIdOf(url.searchParams.get("id"))));
      case "action": {
        const answer = await act(await bodyOf(req));
        opened.clear();
        return json(res, 200, answer);
      }
      case "notices":
        return json(res, 200, listNotices(ROOT));
      case "notice-count": {
        const b = await bodyOf(req);
        return json(res, 200, countNoticeAudience(ROOT, noticeLib.audienceOf(b.to)));
      }
      case "notice-publish": {
        const request = ui.noticePublishRequest(await bodyOf(req), randomUUID(), Date.now());
        const { recipients, max_recipients: max } = countNoticeAudience(ROOT, request.audience);
        if (recipients > max)
          throw new Error(`${recipients} account(s) is more than one publish reaches (${max})`);
        return json(res, 200, publishNotice(target, "reports-ui", ROOT, request));
      }
      case "notice-withdraw": {
        const b = await bodyOf(req);
        if (typeof b.id !== "string" || !noticeLib.NOTICE_ID.test(b.id))
          throw new Error("a notice id");
        return json(res, 200, withdrawNotice(target, "reports-ui", ROOT, b.id));
      }
    }
  } catch (err) {
    return json(res, 400, { error: err.message });
  }
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  const link = `http://127.0.0.1:${port}/?t=${token}`;
  console.log(`[reports-ui] ${target.network}/${target.namespace}`);
  console.log(`[reports-ui] ${link}`);
  console.log("[reports-ui] this machine only; Ctrl-C stops it (and an hour without a request)");
  const opener =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? null : "xdg-open";
  if (opener) spawn(opener, [link], { stdio: "ignore", detached: true }).unref();
  touch();
});
process.on("SIGINT", () => {
  opened.clear();
  process.exit(0);
});

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AnChat reports</title>
<style>
:root{color-scheme:light dark;--fg:#111;--bg:#fff;--mut:#666;--line:#ddd;--warn:#b00020}
@media (prefers-color-scheme:dark){:root{--fg:#eee;--bg:#121212;--mut:#aaa;--line:#333;--warn:#ff6b81}}
body{font:14px/1.45 system-ui,sans-serif;margin:0;color:var(--fg);background:var(--bg)}
header{display:flex;gap:12px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line)}
header b{flex:1} button{font:inherit;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:transparent;color:inherit;cursor:pointer}
button.on{border-color:currentColor} main{display:grid;grid-template-columns:minmax(260px,1fr) 2fr;gap:16px;padding:16px}
.row{padding:8px;border:1px solid var(--line);border-radius:6px;margin-bottom:6px;cursor:pointer}
.row.open{border-left:4px solid var(--warn)} .mut{color:var(--mut)} .warn{color:var(--warn);font-weight:600}
img{max-width:100%;border:1px solid var(--line);border-radius:6px;margin:6px 0}
input,select,textarea{font:inherit;width:100%;box-sizing:border-box;margin:4px 0 8px;padding:6px;background:transparent;color:inherit;border:1px solid var(--line);border-radius:6px}
fieldset{border:1px solid var(--line);border-radius:6px;margin:10px 0} pre{white-space:pre-wrap}
@media (max-width:720px){main{grid-template-columns:1fr}}
</style></head><body>
<header><b>AnChat reports · __NS__</b><button id="tReports" class="on">Reports</button><button id="tNotices">Notices</button></header>
<main id="reportsTab"><section id="list"></section><section id="detail" class="mut">Pick a report.</section></main>
<main id="noticesTab" hidden><section>
<fieldset><legend>New notice “From AnChat”</legend>
<label>Audience<select id="nTo"><option value="everyone">everyone</option><option value="trial">trial</option>
<option value="tier:FREE">tier: FREE</option><option value="tier:PREMIUM">tier: PREMIUM</option><option value="tier:VIP">tier: VIP</option><option value="user">one user</option></select></label>
<input id="nUser" placeholder="username (one user)">
<input id="nTitle" placeholder="title (80)"><textarea id="nBody" rows="5" placeholder="body (600)"></textarea>
<label>Button<select id="nOpen"><option value="">none</option><option>plans:PREMIUM</option><option>plans:VIP</option></select></label>
<input id="nDays" placeholder="days (1-90, 14 by default)">
<button id="nCount">Count</button> <span id="nReach" class="mut"></span>
<input id="nConfirm" placeholder="type everyone to send to everyone" hidden>
<button id="nPublish" disabled>Publish</button> <span id="nOut"></span></fieldset></section>
<section id="nList"></section></main>
<script>
const T=new URLSearchParams(location.search).get("t");history.replaceState(null,"","/");
const api=async(path,body)=>{const r=await fetch(path,{method:body?"POST":"GET",headers:{"x-review-token":T,"content-type":"application/json"},body:body?JSON.stringify(body):undefined});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j;};
const $=id=>document.getElementById(id);const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const age=ms=>{const h=Math.floor((Date.now()-ms)/3600000);return h<48?h+" h":Math.floor(h/24)+" d";};
const kinds=${JSON.stringify(seal.KINDS)};
$("tReports").onclick=()=>{$("reportsTab").hidden=false;$("noticesTab").hidden=true;$("tReports").className="on";$("tNotices").className="";};
$("tNotices").onclick=()=>{$("reportsTab").hidden=true;$("noticesTab").hidden=false;$("tNotices").className="on";$("tReports").className="";loadNotices();};
async function loadList(){const {reports}=await api("/api/reports");$("list").innerHTML=reports.map(r=>'<div class="row '+(r.status==="open"?"open":"")+'" data-id="'+esc(r.report_id)+'"><b>'+esc(r.status)+'</b> · '+age(r.created_at)+' · '+esc(r.target_kind)+(r.kind?' · '+esc(r.kind):'')+'<div class="mut">'+esc(r.report_id)+'</div></div>').join("")||'<p class="mut">No reports.</p>';
document.querySelectorAll(".row").forEach(el=>el.onclick=()=>show(el.dataset.id));}
async function show(id){$("detail").textContent="Opening…";try{const v=await api("/api/report?id="+encodeURIComponent(id));const t=v.target;
const who=t.kind==="user"?esc(t.name)+" · account "+esc(t.user_id):"group "+esc(t.name)+(t.slug?" · /g/"+esc(t.slug):"")+" · "+esc(t.conversation_id);
const s=v.suspension;const held=s&&s.holds;
$("detail").innerHTML='<p class="warn">UNVERIFIED EVIDENCE — what the reporter chose to send; a screenshot can be faked. One uncorroborated report about a private conversation never suspends.</p>'+
'<p><b>Kind</b> '+esc(v.kind)+' · <b>made</b> '+new Date(v.made_at).toISOString()+'<br><b>About</b> '+who+'<br><b>By</b> '+esc(v.reporter_user_id)+' · <b>status</b> '+esc(v.row.status)+(s?' · <b>suspension</b> '+(held?"holds ("+esc(s.reason)+")":"none holds"):"")+'</p><pre>'+esc(v.description)+'</pre>'+
v.screenshots.map(u=>'<img alt="screenshot" src="'+u+'">').join("")+
(v.row.status==="open"?'<fieldset><legend>Close</legend><input id="cNote" placeholder="your note (kept, never shown)"><label><input type="checkbox" id="cNotify" style="width:auto"> tell the reporter</label><input id="cReply" placeholder="optional words to the reporter (300)"><button id="bDismiss">Dismiss</button> <button id="bAction">Close as actioned</button></fieldset>':"")+
(t.kind==="user"?'<fieldset><legend>Account</legend><select id="sReason">'+kinds.map(k=>'<option'+(k===v.preset_reason?" selected":"")+'>'+k+'</option>').join("")+'</select><input id="sDays" placeholder="days (none: until lifted)"><input id="sNote" placeholder="note (kept with the action)"><button id="bSuspend">Suspend account</button> <button id="bLift">Lift</button></fieldset>':
'<fieldset><legend>Public group</legend><select id="gReason"><option>terms</option><option>illegal</option><option>spam</option><option>impersonation</option><option>other</option></select><button id="bTakedown">Take down public group</button></fieldset>')+'<p id="out"></p>';
const run=async(b)=>{try{const a=await api("/api/action",b);$("out").textContent="OK "+JSON.stringify(a);loadList();}catch(e){$("out").textContent=e.message;}};
const close=k=>run({kind:k,report_id:v.row.report_id,note:$("cNote").value,notify:$("cNotify").checked,reply:$("cReply").value});
if($("bDismiss")){$("bDismiss").onclick=()=>close("dismiss");$("bAction").onclick=()=>close("actioned");}
if($("bSuspend")){$("bSuspend").onclick=()=>confirm("Suspend account "+t.user_id+"?")&&run({kind:"suspend",user_id:t.user_id,reason:$("sReason").value,days:$("sDays").value,report_id:v.row.report_id,note:$("sNote").value});
$("bLift").onclick=()=>run({kind:"lift",user_id:t.user_id,note:$("sNote").value});}
if($("bTakedown"))$("bTakedown").onclick=()=>confirm("Take the group down for every member?")&&run({kind:"takedown",conversation_id:t.conversation_id,reason:$("gReason").value});
}catch(e){$("detail").textContent=e.message;}}
const nTo=()=>$("nTo").value==="user"?"user:"+$("nUser").value.trim():$("nTo").value;
$("nTo").onchange=()=>{$("nPublish").disabled=true;$("nConfirm").hidden=$("nTo").value!=="everyone";};
$("nCount").onclick=async()=>{try{const c=await api("/api/notices/count",{to:nTo()});$("nReach").textContent="reaches "+c.recipients+" account(s)"+(c.recipients>c.max_recipients?" — more than one publish reaches":"");$("nPublish").disabled=c.recipients>c.max_recipients;$("nConfirm").hidden=$("nTo").value!=="everyone";}catch(e){$("nReach").textContent=e.message;}};
$("nPublish").onclick=async()=>{try{const a=await api("/api/notices/publish",{to:nTo(),title:$("nTitle").value,body:$("nBody").value,open:$("nOpen").value,days:$("nDays").value,confirm:$("nConfirm").value});$("nOut").textContent="published to "+a.notice.recipient_count+" account(s)";$("nPublish").disabled=true;loadNotices();}catch(e){$("nOut").textContent=e.message;}};
async function loadNotices(){const {notices,now}=await api("/api/notices");$("nList").innerHTML=notices.map(n=>{const st=n.withdrawn_at!=null?"withdrawn":n.expires_at<=now?"expired":"shown";return '<div class="row"><b>'+esc(n.title)+'</b> · '+st+' · '+esc(n.audience)+' · '+n.recipient_count+' account(s)<div class="mut">'+esc(n.body)+'</div>'+(st==="shown"?'<button data-w="'+esc(n.notice_id)+'">Withdraw</button>':"")+'</div>';}).join("");
document.querySelectorAll("[data-w]").forEach(b=>b.onclick=async()=>{if(!confirm("Withdraw this notice?"))return;await api("/api/notices/withdraw",{id:b.dataset.w});loadNotices();});}
loadList();
</script></body></html>`;
