import { MARKET_NAMES } from "../dataforseo/client.js";
import type { Account, Connections, GrantRow, LogEntry, TokenRow } from "../external/store.js";
import type { WorkspaceBadge } from "../workspaces/store.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { LOGO_MARK } from "./brand.js";
import { reportsSection, type ReportsView } from "./reports.js";

/**
 * Plain server-rendered HTML: no scripts, forms post back to the same origin.
 * The CSP allows inline styles and data: images only, so the look is all CSS,
 * system fonts, inline SVG and the logo mark as a data URI (brand.ts).
 *
 * Design: "patch bay". An ink masthead carries the access switch and a board
 * with one status lamp per service; the workspace below is Shipsar's warm
 * ground, with each setting as a labeled row rather than a stack of cards.
 * Colors come from the Shipsar site (frontend/app/globals.css) and its logo.
 */

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "never";

export const STYLE = `
:root{color-scheme:light dark;
--ground:#f6f3ee;--surface:#fffdf9;--sand:#ede7dc;--ink:#14213d;--ink-soft:#4a5672;--line:#e5dfd3;--line-strong:#d6cebf;
--coral:#ef6a4c;--on-coral:#14213d;--link:#33639e;
--good:#1d7346;--good-bg:#dff0e5;--bad:#b3261e;--bad-bg:#fbe4df;--warn:#7d5200;--warn-bg:#fbecc8;
--mast:#14213d;--mast-2:#1c2b4d;--mast-fg:#f6f3ee;--mast-soft:#b4bdd0;--mast-line:#2c3b5e;
--lamp-off:#b9b0a1;--lamp-on:#3fbf74;--lamp-warn:#f5c451;
--font:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
--r-sm:6px;--r-md:10px;--r-lg:16px}
@media (prefers-color-scheme:dark){:root{
--ground:#0c1322;--surface:#121b2e;--sand:#1a2540;--ink:#eef0f5;--ink-soft:#a9b3c8;--line:#24304b;--line-strong:#33415f;
--coral:#f2805f;--link:#9cbde3;
--good:#74d49f;--good-bg:#12301f;--bad:#ff9d8f;--bad-bg:#3a1713;--warn:#f5c451;--warn-bg:#352708;
--mast:#080d19;--mast-2:#111a2e;--mast-line:#22304d;--lamp-off:#56607a}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--ground);color:var(--ink);font:15px/1.55 var(--font);-webkit-font-smoothing:antialiased}
a{color:var(--link);text-underline-offset:2px}a:hover{text-decoration-thickness:2px}
h1,h2,h3{margin:0;font-weight:800;letter-spacing:-.02em;line-height:1.15;text-wrap:balance}
h2{font-size:22px}h3{font-size:16px;letter-spacing:-.01em}
p{margin:0}
.soft{color:var(--ink-soft)}.small{font-size:13px}
.mono,code{font-family:var(--mono);font-size:12.5px;word-break:break-all}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
:focus-visible{outline:2px solid var(--coral);outline-offset:2px}

/* Controls */
.btn{font:inherit;font-size:14px;font-weight:600;line-height:1.2;padding:9px 16px;min-height:42px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:8px;white-space:nowrap}
.btn:hover{border-color:var(--ink-soft)}
.btn.primary{background:var(--coral);border-color:var(--coral);color:var(--on-coral)}
.btn.primary:hover{filter:brightness(1.06)}
.btn.danger{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 40%,transparent);background:transparent}
.btn.danger:hover{background:var(--bad-bg)}
.btn.block{width:100%}
input,select{font:inherit;font-size:15px;padding:9px 12px;min-height:42px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);min-width:0;max-width:100%;width:100%}
input::placeholder{color:color-mix(in srgb,var(--ink-soft) 75%,transparent)}
input:focus,select:focus{outline:2px solid var(--coral);outline-offset:0;border-color:transparent}
input[type=checkbox]{width:18px;height:18px;min-height:0;accent-color:var(--coral);margin:0;flex:none}
.field{display:grid;gap:5px;font-size:13px;font-weight:600;color:var(--ink);flex:1 1 220px;min-width:0}
.field .hint{font-weight:400;color:var(--ink-soft)}
.fields{display:flex;flex-wrap:wrap;gap:12px;align-items:end}
.fields .btn{flex:none}
@media (max-width:519px){.fields .btn{flex:1 1 100%}}
form{margin:0}

/* Status */
.tag{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;background:var(--sand);color:var(--ink-soft)}
.tag.on{background:var(--good-bg);color:var(--good)}.tag.off{background:var(--bad-bg);color:var(--bad)}.tag.warn{background:var(--warn-bg);color:var(--warn)}
.lamp{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--lamp-off);flex:none}
.lamp.on{background:var(--lamp-on);box-shadow:0 0 0 3px color-mix(in srgb,var(--lamp-on) 25%,transparent)}
.lamp.warn{background:var(--lamp-warn);box-shadow:0 0 0 3px color-mix(in srgb,var(--lamp-warn) 25%,transparent)}
.alert{display:flex;gap:10px;align-items:flex-start;border-radius:var(--r-md);padding:12px 14px;margin:0 0 20px;font-size:14px;font-weight:500;border:1px solid transparent}
.alert.error{background:var(--bad-bg);color:var(--bad);border-color:color-mix(in srgb,var(--bad) 25%,transparent)}
.alert.ok{background:var(--good-bg);color:var(--good);border-color:color-mix(in srgb,var(--good) 25%,transparent)}
.alert svg{flex:none;margin-top:2px}
.form-card .alert{margin:0}

/* Brand */
.brand{flex:none;display:inline-flex;align-items:center;gap:10px;color:inherit;text-decoration:none}
.brand img{height:26px;width:auto;display:block}
.brand b{font-size:16px;font-weight:800;letter-spacing:-.01em;white-space:nowrap}
.brand span{font-size:12px;color:var(--mast-soft);font-weight:500}

/* Masthead (signed in) */
.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.mast{background:var(--mast);color:var(--mast-fg);border-bottom:1px solid var(--mast-line)}
.mast-top{display:flex;flex-wrap:nowrap;gap:12px;align-items:center;justify-content:space-between;padding-top:14px;padding-bottom:14px;border-bottom:1px solid var(--mast-line)}
.who{display:flex;align-items:center;gap:12px;font-size:13px;color:var(--mast-soft);min-width:0}
.who .email{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46vw}
@media (max-width:519px){.brand span{display:none}.who .email{max-width:34vw}}
.mast .btn{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}
.mast .btn:hover{border-color:var(--mast-soft)}
.mast .btn.primary{background:var(--coral);border-color:var(--coral);color:var(--on-coral)}
.hero{display:grid;gap:28px;padding-top:36px;padding-bottom:32px}
.state{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:var(--mast-soft)}
.hero h1{font-size:clamp(32px,5.4vw,52px);line-height:1.03;margin:12px 0;max-width:14ch}
.hero p{color:var(--mast-soft);max-width:52ch}
.hero form{margin-top:22px}
.board{background:var(--mast-2);border:1px solid var(--mast-line);border-radius:var(--r-lg);padding:16px}
.board h2{font-size:13px;font-weight:700;letter-spacing:0;color:var(--mast-soft);margin:0 0 10px}
.board ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:4px}
.board a{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:var(--r-sm);color:var(--mast-fg);text-decoration:none;font-size:14px;font-weight:600;min-height:44px;min-width:0}
.board a span{min-width:0}
.board a:hover{background:color-mix(in srgb,var(--mast-fg) 8%,transparent)}
.board a small{display:block;font-size:12px;font-weight:500;color:var(--mast-soft);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.board .count{margin-top:12px;padding-top:12px;border-top:1px solid var(--mast-line);font-size:13px;color:var(--mast-soft);display:flex;flex-wrap:wrap;gap:4px 18px}
.board .count b{color:var(--mast-fg);font-variant-numeric:tabular-nums}
@media (min-width:880px){.hero{grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);align-items:center;padding-top:56px;padding-bottom:52px}}

/* Workspace */
.work{padding-top:28px;padding-bottom:80px}
.steps{margin:0 0 40px;padding:18px 20px;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg)}
.steps h2{font-size:17px;margin-bottom:12px}
.steps ol{list-style:none;margin:0;padding:0;display:grid;gap:10px;counter-reset:s}
.steps li{display:flex;align-items:center;gap:12px;counter-increment:s;font-size:14px;font-weight:600}
.steps li::before{content:counter(s);display:grid;place-items:center;width:28px;height:28px;border-radius:50%;flex:none;font-size:13px;font-weight:800;border:1.5px solid var(--line-strong);color:var(--ink-soft)}
.steps li.done::before{content:"✓";background:var(--good-bg);border-color:transparent;color:var(--good)}
.steps li.done a{color:var(--ink-soft);font-weight:500;text-decoration:line-through;text-decoration-thickness:1px}
@media (min-width:880px){.steps ol{grid-template-columns:repeat(4,1fr)}}
/* A section: its heading and description on top, its content below, full width. */
.panel{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;padding:32px 0;border-top:1px solid var(--line);scroll-margin-top:16px}
.panel:first-of-type{border-top:0;padding-top:4px}
.panel>header h2{font-size:22px}
.panel>header p{margin-top:6px;font-size:14.5px;color:var(--ink-soft);max-width:72ch}
.body{min-width:0;display:grid;gap:14px;align-content:start}

/* Connections as a patch bay */
.bays{border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface);overflow:hidden}
.bay{padding:18px 20px;border-top:1px solid var(--line);display:grid;gap:12px;scroll-margin-top:16px}
.bay:first-child{border-top:0}
.bay-head{display:flex;gap:12px;align-items:flex-start;justify-content:space-between}
.bay-name{display:flex;gap:12px;align-items:flex-start;min-width:0}
.bay-name .lamp{margin-top:6px}
.bay-name .mono{color:var(--ink-soft);display:block;margin-top:3px}
.bay p{font-size:14px;color:var(--ink-soft)}
.bay .row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.checks{display:grid;gap:2px;margin:6px 0 0}
.checks label{display:flex;gap:10px;align-items:center;font-size:14px;padding:7px 10px;border-radius:var(--r-sm);cursor:pointer}
.checks label:hover{background:var(--sand)}
.keyline{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;background:var(--sand);border-radius:var(--r-sm);padding:10px 12px}
fieldset{border:0;margin:0;padding:0;min-width:0}
legend{font-size:13px;font-weight:600;padding:0}

/* Tokens and log */
.fresh{border:1.5px solid var(--coral);background:color-mix(in srgb,var(--coral) 9%,var(--surface));border-radius:var(--r-md);padding:16px;display:grid;gap:10px}
.fresh input{font-family:var(--mono);font-size:13px}
.table{border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface);overflow-x:auto}
td.wide{width:1%;text-align:right}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:left;padding:11px 12px;border-top:1px solid var(--line);vertical-align:middle}
th{font-size:12px;font-weight:700;color:var(--ink-soft);border-top:0;background:var(--sand)}
td.num{font-variant-numeric:tabular-nums;white-space:nowrap}
td.mono{word-break:normal;white-space:nowrap}td.mono.wrap{white-space:normal;overflow-wrap:anywhere}
td .err{display:block;color:var(--bad);font-family:var(--font);font-size:12px;margin-top:2px}
@media (max-width:719px){
  .table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
  .table tr{display:grid;grid-template-columns:84px minmax(0,1fr);gap:6px 12px;padding:14px;border-top:1px solid var(--line)}
  .table tbody tr:first-child{border-top:0}
  .table td{display:contents}
  .table td::before{content:attr(data-label);font-size:12px;font-weight:700;color:var(--ink-soft);padding-top:1px}
  .table td>*{justify-self:start}
  .table td.wide{display:block;grid-column:1/-1;padding:4px 0 0;border:0}.table td.wide::before{content:none}
  .table td.wide:empty{display:none}
}
.empty{border:1.5px dashed var(--line-strong);border-radius:var(--r-lg);padding:22px;text-align:center;color:var(--ink-soft);font-size:14px}
.danger-zone{border:1px solid color-mix(in srgb,var(--bad) 35%,transparent);border-radius:var(--r-lg);padding:18px 20px;display:grid;gap:10px;margin-top:10px}
.danger-zone h3{color:var(--bad)}
.foot{margin-top:24px;font-size:12.5px;color:var(--ink-soft)}

/* Sign-in pages */
.split{min-height:100vh;display:grid;grid-template-rows:auto 1fr}
.side{background:var(--mast);color:var(--mast-fg);padding:22px 20px 26px}
.side .brand{margin-bottom:20px}
.side h1{font-size:clamp(26px,4.4vw,52px);line-height:1.04;max-width:14ch}
.side p{color:var(--mast-soft);margin-top:12px;max-width:44ch;font-size:14px}
.side .diagram{display:none}
.pane{display:grid;align-items:start;padding:28px 20px 48px}
.form-card{width:100%;max-width:420px;margin:0 auto;display:grid;gap:18px}
.form-card h2{font-size:28px}
.form-card form{display:grid;gap:14px}
.form-card .field{flex:none}
.or{display:flex;align-items:center;gap:12px;color:var(--ink-soft);font-size:13px}
.or::before,.or::after{content:"";flex:1;height:1px;background:var(--line-strong)}
.kinds{display:grid;gap:8px}.kinds legend{margin-bottom:6px}.kinds label{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line-strong);border-radius:var(--r-md);padding:10px 12px;cursor:pointer}.kinds label:has(input:checked){border-color:var(--coral);background:color-mix(in srgb,var(--coral) 8%,var(--surface))}.kinds input{margin-top:3px}.kinds label>span{display:grid;gap:2px}
.signup{display:grid;gap:14px}.signup:has(#k-individual:checked) .for-agency,.signup:has(#k-agency:checked) .for-individual{display:none}
.form-card .alt{font-size:14px;color:var(--ink-soft);padding-top:16px;border-top:1px solid var(--line)}
@media (max-width:899px){.side p{display:none}}
@media (min-width:900px){
  .split{grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);grid-template-rows:none}
  .side{padding:44px 56px;display:flex;flex-direction:column}
  .side p{font-size:16px}
  .side{justify-content:center}.side .brand{position:absolute;top:40px;left:56px;margin:0}.side{position:relative}
  .side .diagram{display:block;margin-top:48px;max-width:540px}
  .pane{align-items:center;padding:48px}
}
.diagram svg{width:100%;height:auto;display:block}
.diagram text{font:600 12px var(--font);fill:#f6f3ee}
.diagram .s{fill:#b4bdd0;font-weight:500;font-size:11px}

/* App shell: the logo over the sidebar, and beside it the top bar (with the
   page's title) over the page (signed in). The sidebar is a menu you open on phones (a checkbox, no script) and can be shrunk to icons on wider
   screens (a form that saves the choice in a cookie). */
.topbar .mast-top{border-bottom:0;max-width:none;padding-left:20px;padding-right:20px}
.topbar h1{font-size:20px;line-height:1.25;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.side-brand{background:var(--mast);color:var(--mast-fg);border-bottom:1px solid var(--mast-line);padding:14px 20px;align-items:center}
.wsswitch{display:flex;gap:6px;align-items:center;margin-left:auto;min-width:0}.wsswitch select{width:auto;max-width:34vw;min-height:36px;padding:6px 10px;background:var(--mast-2);color:var(--mast-fg);border-color:var(--mast-line)}.wsswitch .btn{min-height:36px;padding:6px 12px}
.navtoggle{position:absolute;opacity:0;width:1px;height:1px;pointer-events:none}
.menu-btn{display:inline-flex;align-items:center;gap:8px;cursor:pointer;border:1px solid var(--mast-line);border-radius:var(--r-sm);padding:8px 12px;min-height:40px;font-size:14px;font-weight:600;color:var(--mast-fg)}
.navtoggle:focus-visible+.shell .menu-btn,.menu-btn:focus-visible{outline:2px solid var(--coral)}
.mast-top .left{display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 auto}
.mast-top .right{display:flex;align-items:center;gap:12px;flex:none;max-width:60%}
@media (max-width:879px){.topbar .who .email{display:none}}
.app{display:flex;flex-direction:column;min-height:100vh}
/* On phones the menu opens between the top bar and the page. */
.shell{display:flex;flex-direction:column;flex:1 0 auto}
.col{display:contents}
.sidebar{order:1}.col>.main{order:2}
.side-brand{display:none}
.navtoggle:checked+.shell .side-brand{display:flex}
.sidenav{background:var(--surface);border-bottom:1px solid var(--line);padding:10px 12px;display:none;flex-direction:column;gap:2px}
.navtoggle:checked+.shell .sidenav{display:flex}
.sidenav a,.sidenav button.navbtn{display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:var(--r-sm);color:var(--ink);text-decoration:none;font:inherit;font-size:14px;font-weight:600;white-space:nowrap;min-height:40px;background:none;border:0;width:100%;cursor:pointer;text-align:left}
.sidenav a:hover,.sidenav button.navbtn:hover{background:var(--sand)}
.sidenav a[aria-current=page]{background:color-mix(in srgb,var(--coral) 14%,var(--surface));color:var(--ink);box-shadow:inset 3px 0 0 var(--coral)}
.sidenav svg{flex:none;color:var(--ink-soft)}
.sidenav .group{font-size:11.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-soft);padding:14px 12px 6px;white-space:nowrap}
.sidenav .sub{padding-left:24px}
.sidenav form.collapse{display:none;margin-top:auto;padding-top:12px;border-top:1px solid var(--line)}
.main{min-width:0;padding:24px 20px 80px}
.main .wrap{max-width:1480px;margin:0;padding:0}
.main .work{padding-top:8px}
.heroband{border-radius:var(--r-lg);border:1px solid var(--mast-line);margin-bottom:28px}
.heroband .hero{padding:24px}
.pagehead{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;justify-content:space-between;margin-bottom:8px}
.pagehead>div:first-child{flex:1 1 320px;min-width:0}
.pagehead p{color:var(--ink-soft);font-size:14px;margin:0;max-width:110ch}
.pagehead:not(:has(p,a,button)),.ahead:not(:has(p,a,button)){display:none}
@media (min-width:880px){
  .menu-btn{display:none}
  .shell{display:grid;grid-template-columns:232px minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
  /* The logo and top bar stay put; the sidebar and the page scroll on their own. */
  .app{height:100vh;height:100dvh;overflow:hidden}
  .app>.shell{flex:1 1 auto;min-height:0}
  .sidebar,.col{display:flex;flex-direction:column;min-width:0;min-height:0}
  /* The line between the sidebar and the page, from top to bottom. */
  .sidebar{order:0;border-right:1px solid var(--line-strong)}
  .side-brand,.navtoggle:checked+.shell .side-brand{display:flex;flex:none;height:64px;padding:0 20px}
  .topbar{flex:none}
  .topbar .mast-top{height:63px;padding:0 40px}
  .sidenav,.navtoggle:checked+.shell .sidenav{display:flex;flex:1 1 auto;border-bottom:0;padding:16px 12px;overflow-y:auto;overscroll-behavior:contain;min-height:0;scrollbar-width:thin;scrollbar-color:var(--line-strong) transparent}
  .app .main{flex:1 1 auto;overflow-y:auto;min-height:0;scroll-padding-top:16px}
  /* Collapse stays in view at the bottom, even when the links are too tall for the window. */
  .app .sidenav,.app .shell.nav-mini .sidenav{padding-bottom:0}
  .sidenav form.collapse{display:block;position:sticky;bottom:0;background:var(--surface);padding-bottom:12px}
  .shell.nav-mini{grid-template-columns:68px minmax(0,1fr)}
  .shell.nav-mini .side-brand{padding:0;justify-content:center}
  .shell.nav-mini .side-brand b,.shell.nav-mini .side-brand .brand span{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
  .shell.nav-mini .sidenav{padding:16px 8px}
  .shell.nav-mini .sidenav a,.shell.nav-mini .sidenav button.navbtn{justify-content:center;padding:10px 0}
  .shell.nav-mini .sidenav a span,.shell.nav-mini .sidenav button.navbtn span{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  .shell.nav-mini .sidenav .group{font-size:0;padding:10px 0 4px;border-top:1px solid var(--line);margin-top:8px}
  .shell.nav-mini .sidenav .sub{padding-left:0}
  .main{padding:20px 40px 80px}
  .heroband .hero{padding:32px 36px}
}
/* Shorter windows get tighter rows, so the whole menu fits and doesn't scroll. */
@media (min-width:880px) and (max-height:980px){
  .app .sidenav{padding-top:8px;gap:1px}
  .app .sidenav a,.app .sidenav button.navbtn{min-height:34px;padding-top:4px;padding-bottom:4px}
  .app .sidenav .group{padding-top:8px;padding-bottom:2px}
  .app .sidenav form.collapse{padding-top:6px;padding-bottom:6px}
  .app .shell.nav-mini .sidenav{padding-top:8px;padding-bottom:0}
  .app .shell.nav-mini .sidenav a,.app .shell.nav-mini .sidenav button.navbtn{padding-top:4px;padding-bottom:4px}
  .app .shell.nav-mini .sidenav .group{padding:4px 0 0;margin-top:4px;line-height:0}
}
@media (min-width:880px) and (max-height:800px){
  .app .sidenav a,.app .sidenav button.navbtn{min-height:28px;padding-top:2px;padding-bottom:2px}
}
`;

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="#14213d"><link rel="icon" href="${LOGO_MARK}"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

const ICON_OK = `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 8.2l2 2 4-4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_ERR = `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.5v4.2M8 11.2v.1" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`;

export const alert = (kind: "error" | "ok", text: string | null | undefined) =>
  text ? `<div class="alert ${kind}" role="${kind === "error" ? "alert" : "status"}">${kind === "error" ? ICON_ERR : ICON_OK}<span>${esc(text)}</span></div>` : "";
export const APP = "SocioWeft";

export const brand = (href = "/") =>
  `<a class="brand" href="${href}"><img src="${LOGO_MARK}" alt="" width="37" height="26"><b>SocioWeft</b><span>for Claude</span></a>`;

/** The sign-in pages' picture: the services wired into SocioWeft, and on into Claude. */
const DIAGRAM = (() => {
  const sources = ["Search Console", "Analytics", "Bing Webmaster", "Clarity", "DataForSEO", "PageSpeed", "Instagram"];
  const colors = ["#f7931e", "#e92d6c", "#9d8cff", "#ef6a4c", "#f5c451", "#8fb3d9", "#d6249f"];
  const hubY = 158;
  const rows = sources
    .map((s, i) => {
      const y = 4 + i * 46;
      const mid = y + 16;
      return `<path d="M151 ${mid} C192 ${mid} 192 ${hubY} 226 ${hubY}" fill="none" stroke="${colors[i]}" stroke-width="2" stroke-linecap="round"/><rect x="0.5" y="${y}" width="150" height="32" rx="8" fill="#ffffff" fill-opacity=".05" stroke="#ffffff" stroke-opacity=".18"/><circle cx="16" cy="${mid}" r="4" fill="${colors[i]}"/><text x="29" y="${mid + 4}">${s}</text>`;
    })
    .join("");
  return `<div class="diagram"><svg viewBox="0 0 442 326" role="img" aria-label="Search Console, Analytics, Bing Webmaster, Clarity, DataForSEO, PageSpeed and Instagram connect to SocioWeft, which Claude reads with your token">${rows}<rect x="226" y="${hubY - 36}" width="110" height="72" rx="12" fill="#f6f3ee"/><image href="${LOGO_MARK}" x="265" y="${hubY - 26}" width="32" height="22"/><text x="281" y="${hubY + 20}" text-anchor="middle" style="fill:#14213d;font-weight:800">SocioWeft</text><path d="M336 ${hubY} L370 ${hubY}" stroke="#ef6a4c" stroke-width="2.5" stroke-dasharray="2 5" stroke-linecap="round"/><text x="353" y="${hubY - 10}" text-anchor="middle" class="s">token</text><rect x="370" y="${hubY - 22}" width="72" height="44" rx="22" fill="#ef6a4c"/><text x="406" y="${hubY + 4}" text-anchor="middle" style="fill:#14213d;font-weight:800">Claude</text></svg></div>`;
})();

function authShell(title: string, inner: string): string {
  return page(
    `${title} · ${APP}`,
    `<div class="split"><aside class="side">${brand("/login")}
      <h1>Your search, analytics and Instagram, inside Claude.</h1>
      <p>Connect Search Console, Analytics, Bing, Clarity, DataForSEO, PageSpeed and Instagram once. Claude then uses them with your own token, on your own accounts. Anything that changes something waits for your yes. <a href="/about" style="color:inherit">What it does</a></p>
      ${DIAGRAM}</aside>
    <main class="pane"><div class="form-card">${inner}<p class="small soft"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/contact">Contact</a></p></div></main></div>`,
  );
}

/** A visible label over its input. `hint` is trusted HTML. */
export const field = (label: string, input: string, hint = "") =>
  `<label class="field"><span>${esc(label)}${hint ? ` <span class="hint">${hint}</span>` : ""}</span>${input}</label>`;

export interface AuthPageOpts {
  error?: string | null;
  notice?: string | null;
  googleReady: boolean;
  emailReady: boolean;
  setupProblem?: string | null;
}

const G_LOGO = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>`;
const googleButton = (label: string) => `<a class="btn block" href="/login/google">${G_LOGO}${esc(label)}</a>`;

export function loginPage(o: AuthPageOpts): string {
  const google = o.googleReady ? googleButton("Sign in with Google") : "";
  const email = `<form method="post" action="/login">
      ${field("Email", `<input name="email" type="email" autocomplete="username" required>`)}
      ${field("Password", `<input name="password" type="password" autocomplete="current-password" required>`)}
      <button class="btn primary block" type="submit">Sign in</button>
    </form>
    <p class="small"><a href="/forgot">Forgot your password?</a></p>`;
  return authShell(
    "Sign in",
    `<div><h2>Welcome back</h2><p class="soft" style="margin-top:6px">Sign in to manage your connections and tokens.</p></div>
    ${alert("error", o.setupProblem)}${alert("ok", o.notice)}${alert("error", o.error)}
    ${google}${google ? `<div class="or">or with email</div>` : ""}${email}
    <p class="alt">No account yet? <a href="/signup">Create one, it's free</a>.</p>`,
  );
}

export function signupPage(o: AuthPageOpts): string {
  // Individual or Agency: the radios belong to the email form; each Google button carries its own choice.
  const google = o.googleReady
    ? `<a class="btn block for-individual" href="/login/google?kind=individual">${G_LOGO}Sign up with Google as an individual</a><a class="btn block for-agency" href="/login/google?kind=agency">${G_LOGO}Sign up with Google as an agency</a>`
    : "";
  const kinds = `<fieldset class="kinds"><legend>I'm signing up as</legend>
      <label><input type="radio" name="kind" value="individual" form="signup-form" id="k-individual" checked><span><strong>An individual</strong><span class="small soft">I manage my own account.</span></span></label>
      <label><input type="radio" name="kind" value="agency" form="signup-form" id="k-agency"><span><strong>An agency</strong><span class="small soft">I manage accounts for clients, with a team. I'm the admin.</span></span></label></fieldset>`;
  const email = o.emailReady
    ? `<form method="post" action="/signup" id="signup-form">
        <div class="for-agency">${field("Agency name", `<input name="agency" maxlength="60" autocomplete="organization">`, "optional")}</div>
        ${field("Email", `<input name="email" type="email" autocomplete="email" required>`)}
        ${field("Password", `<input name="password" type="password" minlength="12" maxlength="200" autocomplete="new-password" required>`, "12 characters or more")}
        <button class="btn primary block" type="submit">Create account</button>
      </form>`
    : `<p class="soft">Sign-up with email isn't available on this server yet (it can't send emails). ${o.googleReady ? "Use Google above." : ""}</p>`;
  return authShell(
    "Create an account",
    `<div><h2>Create an account</h2><p class="soft" style="margin-top:6px">Free. Your account, tokens and connected services are yours alone.</p></div>
    ${alert("error", o.setupProblem)}${alert("error", o.error)}<div class="signup">${kinds}${google}${google ? `<div class="or">or with email</div>` : ""}${email}</div>
    <p class="alt">Already have one? <a href="/login">Sign in</a>.</p>`,
  );
}

export function checkEmailPage(email: string, what: "confirm" | "reset"): string {
  return authShell(
    "Check your email",
    `<div><h2>Check your email</h2><p style="margin-top:10px">If <strong>${esc(email)}</strong> ${what === "confirm" ? "can sign up" : "has an account"}, we've sent it a link to ${what === "confirm" ? "confirm the address" : "set a new password"}. It works once, for ${what === "confirm" ? "24 hours" : "1 hour"}.</p></div>
    <p class="alt"><a href="/login">Back to sign in</a></p>`,
  );
}

export function forgotPage(error?: string | null): string {
  return authShell(
    "Forgot password",
    `<div><h2>Reset your password</h2><p class="soft" style="margin-top:6px">We'll email you a link to choose a new one.</p></div>${alert("error", error)}
    <form method="post" action="/forgot">${field("Email", `<input name="email" type="email" autocomplete="email" required>`)}<button class="btn primary block" type="submit">Send a reset link</button></form>
    <p class="alt"><a href="/login">Back to sign in</a></p>`,
  );
}

export function resetPage(token: string, error?: string | null): string {
  return authShell(
    "New password",
    `<div><h2>Choose a new password</h2><p class="soft" style="margin-top:6px">Every other session is signed out once you save it.</p></div>${alert("error", error)}
    <form method="post" action="/reset"><input type="hidden" name="t" value="${esc(token)}">
      ${field("New password", `<input name="password" type="password" minlength="12" maxlength="200" autocomplete="new-password" required>`, "12 characters or more")}
      ${field("Repeat it", `<input name="confirm" type="password" minlength="12" maxlength="200" autocomplete="new-password" required>`)}
      <button class="btn primary block" type="submit">Save password</button></form>`,
  );
}

export interface ConsentView {
  account: Account;
  clientName: string;
  redirectUri: string;
  /** The authorization request, posted back with the decision. */
  params: Record<string, string>;
  enabled: boolean;
  /** The client workspace the app would get, when it isn't the person's own account. */
  workspaceName?: string | null;
}

/** The OAuth approval screen. */
export function consentPage(v: ConsentView): string {
  const u = new URL(v.redirectUri);
  const where = u.protocol === "https:" || u.protocol === "http:" ? u.host : u.protocol.replace(/:$/, " app");
  const hidden = Object.entries(v.params)
    .map(([k, val]) => `<input type="hidden" name="${esc(k)}" value="${esc(val)}">`)
    .join("");
  return authShell(
    "Allow access",
    `<div><h2>Allow ${esc(v.clientName)}?</h2><p class="soft" style="margin-top:8px">It wants to use ${v.workspaceName ? `the SocioWeft tools of the client <strong>${esc(v.workspaceName)}</strong>, approved by` : "your SocioWeft tools as"} <strong>${esc(v.account.email)}</strong>, then return to <span class="mono">${esc(where)}</span>.</p></div>
    <div class="keyline small" style="display:grid;gap:6px"><span>It can use the tools for the services you've connected, under your switch and activity log.</span><span>It never sees your keys or password. You can disconnect it any time under Connected apps.</span></div>
    ${v.enabled ? "" : `<div class="alert error" role="alert"><span>MCP access is switched off on your account. The app can connect, but every tool call is refused until you turn access on.</span></div>`}
    <form method="post" action="/authorize">${hidden}<input type="hidden" name="decision" value="allow"><button class="btn primary block" type="submit">Allow</button></form>
    <form method="post" action="/authorize">${hidden}<input type="hidden" name="decision" value="deny"><button class="btn block" type="submit">Cancel</button></form>
    <p class="alt small">Only allow apps you've just added yourself, such as a Claude connector.</p>`,
  );
}

/** Asks before unsubscribing: a GET must not change anything, since mail scanners open links. */
export function unsubscribePage(what: string, action: string): string {
  return authShell(
    "Unsubscribe",
    `<div><h2>Stop ${esc(what)}?</h2><p style="margin-top:10px">Press the button to stop getting ${esc(what)} by email. Nothing else changes.</p></div><form method="post" action="${esc(action)}"><button class="btn primary block" type="submit">Unsubscribe</button></form>`,
  );
}

export function messagePage(title: string, text: string, link = { href: "/login", label: "Sign in" }): string {
  return authShell(title, `<div><h2>${esc(title)}</h2><p style="margin-top:10px">${esc(text)}</p></div><p><a class="btn primary" href="${esc(link.href)}">${esc(link.label)}</a></p>`);
}

export interface HomeView {
  account: Account;
  mcpUrl: string;
  tokens: TokenRow[];
  /** Apps (e.g. Claude) connected with OAuth. */
  apps?: GrantRow[];
  /** ?key= in the URL still works (legacy). */
  allowUrlTokens?: boolean;
  log: LogEntry[];
  connections: Connections;
  googleReady: boolean;
  /** The server's Meta app is set up, so accounts can connect Instagram. */
  metaReady?: boolean;
  /** The server's Facebook Pages login configuration is set up, so accounts can connect Facebook. */
  facebookReady?: boolean;
  /** The server's LinkedIn app is set up, so accounts can connect LinkedIn. */
  linkedinReady?: boolean;
  newToken?: { name: string; token: string } | null;
  /** Weekly report and SEO alert settings (reports.ts). */
  reports?: ReportsView;
  notice?: string | null;
  error?: string | null;
  /** Which page of the signed-in app (sidebar): dashboard (default), mcp, settings or activity. */
  view?: HomeTab;
  /** The Dashboard's charts (src/insights/views.ts), rendered by the handler. */
  overview?: string;
}

const OUTCOME_TAG: Record<string, string> = {
  read: `<span class="tag">Read</span>`,
  dry_run: `<span class="tag warn">Dry run</span>`,
  applied: `<span class="tag on">Done</span>`,
  failed: `<span class="tag off">Failed</span>`,
  blocked: `<span class="tag off">Blocked</span>`,
};

export type Lamp = "on" | "off" | "warn";
export const lamp = (l: Lamp) => `<span class="lamp${l === "off" ? "" : ` ${l}`}" aria-hidden="true"></span>`;
export const tag = (l: Lamp, label: string) => `<span class="tag${l === "off" ? "" : ` ${l}`}">${esc(label)}</span>`;
const removeButton = (service: string) =>
  `<form method="post" action="/connections/${service}/remove"><button class="btn danger" type="submit">Remove</button></form>`;

interface ServiceView {
  id: string;
  title: string;
  short: string;
  tools: string;
  lamp: Lamp;
  label: string;
  body: string;
}

function services(v: HomeView): ServiceView[] {
  const c = v.connections;
  const g = c.google;
  const googleBody = !v.googleReady
    ? `<p>Not available on this server yet (its Google OAuth client isn't set up).</p>`
    : !g
      ? `<p>Read-only access to your Search Console and Analytics. Google asks you to allow it.</p><div class="row"><a class="btn primary" href="/connect/google">Connect Google</a></div>`
      : `<p>Connected ${esc(when(g.connectedAt))}. Read only.</p>
        <form method="post" action="/connections/google/settings" style="display:grid;gap:16px">
          <fieldset><legend>Search Console properties the tools may read <span class="soft" style="font-weight:400">(the first ticked is the default)</span></legend>
          <div class="checks">${
            (g.available ?? []).length
              ? (g.available ?? []).map((s) => `<label><input type="checkbox" name="gsc" value="${esc(s)}"${g.gscSites.includes(s) ? " checked" : ""}> <span class="mono">${esc(s)}</span></label>`).join("")
              : `<p>This Google account can't see any Search Console property. Add it as a user in Search Console, then refresh the list.</p>`
          }</div></fieldset>
          <div class="fields">${field("GA4 property id", `<input name="ga4" inputmode="numeric" pattern="[0-9]*" maxlength="20" value="${esc(g.ga4PropertyId ?? "")}" placeholder="412345678">`, "Analytics &gt; Admin &gt; Property details")}<button class="btn primary" type="submit">Save</button></div>
        </form>
        <div class="row"><form method="post" action="/connections/google/refresh"><button class="btn" type="submit">Refresh property list</button></form>${removeButton("google")}</div>`;

  // Once saved, Replace sits beside Remove; the form attribute ties it to its own form.
  const keyForm = (service: string, fields: string, saved: boolean, help: string) =>
    saved
      ? `<p>${help}</p><form method="post" action="/connections/${service}" id="f-${service}"><div class="fields">${fields}</div></form><div class="row"><button class="btn" type="submit" form="f-${service}">Replace</button>${removeButton(service)}</div>`
      : `<p>${help}</p><form method="post" action="/connections/${service}"><div class="fields">${fields}<button class="btn primary" type="submit">Save</button></div></form>`;
  const secret = (name: string, label: string, hint = "") => field(label, `<input name="${name}" type="password" autocomplete="off" required>`, hint);
  const market = c.dataforseo?.market ?? "india";
  const yes = (on: boolean): Lamp => (on ? "on" : "off");

  return [
    { id: "google", title: "Google Search Console and Analytics", short: "Google", tools: "gsc_* ga_*", lamp: yes(Boolean(g)), label: g ? "Connected" : "Not connected", body: googleBody },
    {
      id: "bing",
      title: "Bing Webmaster Tools",
      short: "Bing",
      tools: "bing_*",
      lamp: yes(Boolean(c.bing)),
      label: c.bing ? "Connected" : "Not connected",
      body: keyForm("bing", `${secret("apiKey", "API key")}${field("Site as Bing lists it", `<input name="siteUrl" type="url" value="${esc(c.bing?.siteUrl ?? "")}">`, "optional")}`, Boolean(c.bing), "bing.com/webmasters &gt; Settings &gt; API access &gt; API Key."),
    },
    { id: "clarity", title: "Microsoft Clarity", short: "Clarity", tools: "clarity_insights", lamp: yes(Boolean(c.clarity)), label: c.clarity ? "Connected" : "Not connected", body: keyForm("clarity", secret("token", "Data Export token"), Boolean(c.clarity), "Clarity &gt; your project &gt; Settings &gt; Data Export &gt; Generate new API token.") },
    {
      id: "dataforseo",
      title: "DataForSEO",
      short: "DataForSEO",
      tools: "keyword_* serp_check rank_check …",
      lamp: yes(Boolean(c.dataforseo)),
      label: c.dataforseo ? "Connected" : "Not connected",
      body: keyForm(
        "dataforseo",
        `${field("API login", `<input name="login" autocomplete="off" required>`)}${secret("password", "API password")}${field("Default country", `<select name="market">${MARKET_NAMES.map((m) => `<option value="${m}"${m === market ? " selected" : ""}>${m.replace(/_/g, " ")}</option>`).join("")}</select>`)}`,
        Boolean(c.dataforseo),
        "You pay DataForSEO per call. app.dataforseo.com &gt; API Access: the API login and API password, not your sign-in password.",
      ),
    },
    {
      id: "pagespeed",
      title: "PageSpeed Insights",
      short: "PageSpeed",
      tools: "pagespeed_check",
      lamp: c.pagespeed ? "on" : "warn",
      label: c.pagespeed ? "Own key" : "Shared quota",
      body: keyForm("pagespeed", secret("apiKey", "Google API key", "optional"), Boolean(c.pagespeed), "Works without a key on Google's shared quota, which often runs out. A Google API key with the PageSpeed Insights API enabled avoids that."),
    },
    {
      id: "indexnow",
      title: "IndexNow",
      short: "IndexNow",
      tools: "indexnow_submit",
      lamp: c.site && c.indexnow ? "on" : "off",
      label: c.site ? "Key ready" : "Needs website",
      body:
        c.site && c.indexnow
          ? `<p>Your site must serve this key as a text file before submissions are accepted:</p><div class="keyline"><span class="mono">${esc(`${c.site.url}/${c.indexnow.key}.txt`)}</span></div><p>The file contains only <span class="mono">${esc(c.indexnow.key)}</span>.</p>`
          : `<p>Set <a href="#site">your website</a> first. A key then appears here for your site to serve.</p>`,
    },
    instagramView(v),
    facebookView(v),
    linkedinView(v),
  ];
}

const DAY_MS = 86_400_000;

function instagramView(v: HomeView): ServiceView {
  const ig = v.connections.instagram;
  const base = { id: "instagram", title: "Instagram", short: "Instagram", tools: "ig_*" };
  if (!v.metaReady && !ig) return { ...base, lamp: "off", label: "Not available", body: `<p>Not available on this server yet (its Meta app isn't set up).</p>` };
  if (!ig) {
    return {
      ...base,
      lamp: "off",
      label: "Not connected",
      body: `<p>Posts, insights and comments; replies, hiding comments and publishing, always shown to you first as a dry run. Needs an Instagram Business or Creator account linked to a Facebook Page. Meta asks you to pick it and allow access.</p><div class="row"><a class="btn primary" href="/connect/instagram">Connect Instagram</a></div>`,
    };
  }
  const left = ig.expiresAt ? Date.parse(ig.expiresAt) - Date.now() : Infinity;
  const expired = left <= 0;
  const soon = left < 7 * DAY_MS;
  const chosen = ig.accounts.find((x) => x.id === ig.igUserId);
  const picker =
    ig.accounts.length > 1
      ? `<form method="post" action="/connections/instagram/settings"><div class="fields">${field("Account the tools use", `<select name="ig">${ig.accounts.map((x) => `<option value="${esc(x.id)}"${x.id === ig.igUserId ? " selected" : ""}>@${esc(x.username)}${x.page ? ` (${esc(x.page)})` : ""}</option>`).join("")}</select>`)}<button class="btn" type="submit">Save</button></div></form>`
      : "";
  const until = ig.expiresAt ? new Date(ig.expiresAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }) : null;
  return {
    ...base,
    lamp: expired ? "off" : soon ? "warn" : "on",
    label: expired ? "Expired" : soon ? "Expires soon" : "Connected",
    body: `<p>Connected as <strong>@${esc(ig.username)}</strong>${chosen?.page ? ` (Page ${esc(chosen.page)})` : ""}, ${esc(when(ig.connectedAt))}. ${
      expired ? "Meta's sign-in has expired: reconnect to use the tools again." : until ? `Meta's sign-in lasts until ${esc(until)}; reconnect before then.` : ""
    }</p>${picker}<div class="row"><a class="btn${expired || soon ? " primary" : ""}" href="/connect/instagram">Reconnect Instagram</a>${removeButton("instagram")}</div>`,
  };
}

function facebookView(v: HomeView): ServiceView {
  const fb = v.connections.facebook;
  const base = { id: "facebook", title: "Facebook Pages", short: "Facebook", tools: "fb_*" };
  if (!v.facebookReady && !fb) return { ...base, lamp: "off", label: "Not available", body: `<p>Not available on this server yet (its Facebook login configuration isn't set up).</p>` };
  const hint = `<p class="note">If Instagram is connected too, keep its Page ticked when Meta asks.</p>`;
  if (!fb) {
    return {
      ...base,
      lamp: "off",
      label: "Not connected",
      body: `<p>Posts, comments and insights of the Pages you manage; publishing, scheduling, replies and deleting are always shown to you first as a dry run.</p>${hint}<div class="row"><a class="btn primary" href="/connect/facebook">Connect Facebook</a></div>`,
    };
  }
  const chosen = fb.pages.find((p) => p.id === fb.pageId);
  const picker =
    fb.pages.length > 1
      ? `<form method="post" action="/connections/facebook/settings"><div class="fields">${field("Page the tools use by default", `<select name="page">${fb.pages.map((p) => `<option value="${esc(p.id)}"${p.id === fb.pageId ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select>`)}<button class="btn" type="submit">Save</button></div></form>`
      : "";
  return {
    ...base,
    lamp: "on",
    label: "Connected",
    body: `<p>${fb.pages.length === 1 ? "1 Page" : `${fb.pages.length} Pages`} connected, ${esc(when(fb.connectedAt))}. The tools use <strong>${esc(chosen?.name ?? "")}</strong>${fb.pages.length > 1 ? " unless you name another" : ""}. To add or remove Pages, reconnect.</p>${hint}${picker}<div class="row"><a class="btn" href="/connect/facebook">Reconnect Facebook</a>${removeButton("facebook")}</div>`,
  };
}

function linkedinView(v: HomeView): ServiceView {
  const li = v.connections.linkedin;
  const base = { id: "linkedin", title: "LinkedIn Pages", short: "LinkedIn", tools: "li_*" };
  if (!v.linkedinReady && !li) return { ...base, lamp: "off", label: "Not available", body: `<p>Not available on this server yet (its LinkedIn app isn't set up).</p>` };
  if (!li) {
    return {
      ...base,
      lamp: "off",
      label: "Not connected",
      body: `<p>Results, posts, followers and visitors of every LinkedIn Page you're a Super admin of, for the LinkedIn report and Claude. SocioWeft only reads: it never posts to LinkedIn.</p><div class="row"><a class="btn primary" href="/connect/linkedin">Connect LinkedIn</a></div>`,
    };
  }
  // With a refresh token the sign-in renews itself until that one ends.
  const until = li.refreshExpiresAt ?? li.expiresAt;
  const left = Date.parse(until) - Date.now();
  const expired = left <= 0;
  const soon = left < 7 * DAY_MS;
  const chosen = li.pages.find((p) => p.id === li.pageId);
  const picker =
    li.pages.length > 1
      ? `<form method="post" action="/connections/linkedin/settings"><div class="fields">${field("Page shown first and used by default", `<select name="page">${li.pages.map((p) => `<option value="${esc(p.id)}"${p.id === li.pageId ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select>`)}<button class="btn" type="submit">Save</button></div></form>`
      : "";
  const date = new Date(until).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
  return {
    ...base,
    lamp: expired ? "off" : soon ? "warn" : "on",
    label: expired ? "Expired" : soon ? "Expires soon" : "Connected",
    body: `<p>${li.pages.length === 1 ? "1 Page" : `${li.pages.length} Pages`} connected, ${esc(when(li.connectedAt))}. The tools use <strong>${esc(chosen?.name ?? "")}</strong>${li.pages.length > 1 ? " unless you name another" : ""}. ${expired ? "LinkedIn's sign-in has expired: reconnect to use it again." : `LinkedIn's sign-in lasts until ${esc(date)}. Reconnect before then, or after you become admin of a new Page.`}</p>${picker}<div class="row"><a class="btn" href="/linkedin">Open the report</a><a class="btn${expired || soon ? " primary" : ""}" href="/connect/linkedin">Reconnect LinkedIn</a>${removeButton("linkedin")}</div>`,
  };
}

function connectionsSection(list: ServiceView[]): string {
  const bays = list
    .map(
      (s) =>
        `<div class="bay" id="c-${s.id}"><div class="bay-head"><div class="bay-name">${lamp(s.lamp)}<div><h3>${esc(s.title)}</h3><span class="mono">${esc(s.tools)}</span></div></div>${tag(s.lamp, s.label)}</div>${s.body}</div>`,
    )
    .join("");
  return `<section class="panel" id="connections"><header><h2>Connections</h2><p>Each one is used only by this account's tools. Keys are stored encrypted and never shown again.</p></header>
    <div class="body"><div class="bays">${bays}</div></div></section>`;
}

export function homePage(v: HomeView): string {
  const a = v.account;
  const view: HomeTab = v.view ?? "dashboard";
  const site = v.connections.site;
  const list = services(v);
  const keyed = list.filter((s) => ["google", "bing", "clarity", "dataforseo", "pagespeed", "instagram", "facebook", "linkedin"].includes(s.id));
  const live = keyed.filter((s) => s.lamp === "on").length;
  const activeTokens = v.tokens.filter((t) => !t.revokedAt).length;

  const steps: [string, string, boolean][] = [
    ["/settings#site", "Set your website", Boolean(site)],
    ["/settings#connections", "Connect a service", live > 0],
    ["/mcp-access#tokens", "Connect Claude", activeTokens > 0 || (v.apps ?? []).length > 0],
    ["/mcp-access#access", "Turn access on", a.enabled],
  ];
  const stepsBox = steps.every(([, , done]) => done)
    ? ""
    : `<div class="steps"><h2 id="steps-title">Four steps to use it in Claude</h2><ol aria-labelledby="steps-title">${steps
        .map(([href, label, done]) => `<li${done ? ` class="done"` : ""}><a href="${href}">${label}</a>${done ? `<span class="sr"> (done)</span>` : ""}</li>`)
        .join("")}</ol></div>`;

  const websiteSection = `<section class="panel" id="site"><header><h2>Your website</h2><p>The site the audit, IndexNow, rank checks and Bing use. Tools stay off until it is set.</p></header>
    <div class="body"><form method="post" action="/site"><div class="fields">${field("Website address", `<input name="url" type="url" required placeholder="https://www.yoursite.com" value="${esc(site?.url ?? "")}">`)}<button class="btn${site ? "" : " primary"}" type="submit">${site ? "Change" : "Save"}</button></div></form></div></section>`;

  const fresh = v.newToken
    ? `<div class="fresh" role="status"><p><strong>Copy the token for ${esc(v.newToken.name)} now.</strong> It isn't shown again; only a hash is kept.</p>
        <input readonly value="${esc(v.newToken.token)}" aria-label="New token">
        <p class="small soft">Send it in a header, never in a URL. Claude Code:</p>
        <div class="keyline small"><span class="mono">claude mcp add --transport http socioweft ${esc(v.mcpUrl)} --header "Authorization: Bearer ${esc(v.newToken.token)}"</span></div></div>`
    : "";
  const apps = v.apps ?? [];
  const appRows = apps.length
    ? `<div class="table"><table><thead><tr><th>App</th><th>Connected</th><th>Last used</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${apps
        .map(
          (g) =>
            `<tr><td data-label="App"><strong>${esc(g.clientName)}</strong></td><td data-label="Connected" class="num">${esc(when(g.createdAt))}</td><td data-label="Last used" class="num">${esc(when(g.lastUsedAt))}</td><td class="wide"><form method="post" action="/apps/revoke"><input type="hidden" name="id" value="${esc(g.id)}"><button class="btn danger" type="submit">Disconnect</button></form></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<div class="empty">No apps connected yet. Add the connector URL in Claude and approve it here.</div>`;
  const tokenRows = v.tokens.length
    ? `<div class="table"><table><thead><tr><th>Name</th><th>Token</th><th>Made</th><th>Last used</th><th>Status</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${v.tokens
        .map(
          (t) =>
            `<tr><td data-label="Name"><strong>${esc(t.name)}</strong></td><td data-label="Token" class="mono">${esc(t.prefix)}…</td><td data-label="Made" class="num">${esc(when(t.createdAt))}</td><td data-label="Last used" class="num">${esc(when(t.lastUsedAt))}</td><td data-label="Status">${t.revokedAt ? `<span><span class="tag off">Revoked</span><span class="small soft" style="display:block;margin-top:3px;white-space:nowrap">${esc(when(t.revokedAt))}</span></span>` : `<span class="tag on">Active</span>`}</td><td class="wide">${t.revokedAt ? "" : `<form method="post" action="/tokens/revoke"><input type="hidden" name="id" value="${esc(t.id)}"><button class="btn danger" type="submit">Revoke</button></form>`}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<div class="empty">No tokens. You only need one for Claude Code or scripts.</div>`;
  const tokensSection = `<section class="panel" id="tokens"><header><h2>Connect Claude</h2><p>Claude signs in with OAuth: no token to copy. Approve each app once; disconnect it any time.</p></header>
      <div class="body"><div class="keyline small"><span class="soft">Connector URL</span><span class="mono">${esc(v.mcpUrl)}</span></div>
      <p class="small soft">Claude: Settings &gt; Connectors &gt; Add custom connector, paste the URL, then press Connect and allow it here. Claude Code: <span class="mono">claude mcp add --transport http socioweft ${esc(v.mcpUrl)}</span>, then <span class="mono">/mcp</span> to sign in.</p>
      <h3 style="margin-top:6px">Connected apps</h3>${appRows}
      <h3 style="margin-top:10px">Header tokens <span class="soft small" style="font-weight:500">for scripts and Claude Code without OAuth</span></h3>
      ${v.allowUrlTokens !== false && v.tokens.some((t) => !t.revokedAt) ? `<div class="alert error" role="alert" style="margin:0"><span>Putting a token in the URL (<span class="mono">?key=</span>) still works but is unsafe: URLs end up in logs. Switch those connectors to OAuth, then revoke the token.</span></div>` : ""}
      <form method="post" action="/tokens"><div class="fields">${field("Token name", `<input name="name" maxlength="60" required placeholder="Deploy script">`)}<button class="btn" type="submit">Make token</button></div></form>
      ${fresh}${tokenRows}</div></section>`;

  const logSection = `<section class="panel" id="activity"><header><h2>Activity</h2><p>${v.log.length ? `The latest ${v.log.length} ${v.log.length === 1 ? "entry" : "entries"} (the log keeps 1,000). ` : ""}Tool arguments only, never keys or answers.</p></header>
      <div class="body">${
        v.log.length
          ? `<div class="table"><table><thead><tr><th>When</th><th>Who</th><th>Tool</th><th>Target</th><th>Result</th></tr></thead><tbody>${v.log
              .map(
                (e) =>
                  `<tr><td data-label="When" class="num">${esc(when(e.at))}</td><td data-label="Who">${esc(e.who)}</td><td data-label="Tool" class="mono">${esc(e.tool ?? e.resource)}</td><td data-label="Target" class="mono wrap">${esc(e.target ?? "")}${e.error ? `<span class="err">${esc(e.error)}</span>` : ""}</td><td data-label="Result">${OUTCOME_TAG[e.outcome] ?? esc(e.outcome)}</td></tr>`,
              )
              .join("")}</tbody></table></div>`
          : `<div class="empty">Nothing logged yet. Calls from Claude and changes made here show up in this list.</div>`
      }</div></section>`;

  const accountSection = `<section class="panel" id="account"><header><h2>Your account</h2><p>${a.hasPassword ? "Change your password. Every other session is signed out." : "You sign in with Google. Set a password to sign in with email too."} At least 12 characters.</p></header>
      <div class="body"><form method="post" action="/password"><input type="hidden" name="email" value="${esc(a.email)}" autocomplete="username"><div class="fields">
      ${a.hasPassword ? field("Current password", `<input name="current" type="password" maxlength="200" required autocomplete="current-password">`) : ""}
      ${field("New password", `<input name="password" type="password" minlength="12" maxlength="200" required autocomplete="new-password">`)}
      ${field("Repeat it", `<input name="confirm" type="password" minlength="12" maxlength="200" required autocomplete="new-password">`)}
      <button class="btn" type="submit">${a.hasPassword ? "Change password" : "Set password"}</button></div></form>
      <div class="danger-zone"><h3>Delete this account</h3><p class="small soft">Deletes the account, its tokens, connections and log for good. Connectors stop working at once.</p>
      <form method="post" action="/account/delete"><div class="fields">${field("Type your email to confirm", `<input name="confirm" required autocomplete="off">`)}<button class="btn danger" type="submit">Delete account</button></div></form></div></div></section>`;

  const accessPanel = `<section class="panel" id="access"><header><h2>Access</h2><p>One switch for every tool. While it's off, each call is refused and logged as blocked.</p></header>
      <div class="body"><div class="keyline">${lamp(a.enabled ? "on" : "off")}<strong>MCP access is ${a.enabled ? "on" : "off"}</strong><span class="soft small">Last changed ${esc(when(a.enabledAt))}</span></div>
      <form method="post" action="/switch"><input type="hidden" name="enabled" value="${a.enabled ? "0" : "1"}"><input type="hidden" name="back" value="mcp"><button class="btn${a.enabled ? "" : " primary"}" type="submit">${a.enabled ? "Turn access off" : "Turn access on"}</button></form></div></section>`;

  const heads: Record<HomeTab, [string, string]> = {
    dashboard: ["Dashboard", "Your top numbers at a glance. Open Reports for the details."],
    activity: ["Activity", "What Claude, your connectors and this app did on your account, newest first."],
    mcp: ["MCP", "Connect Claude and other apps to your tools, and switch access on or off."],
    settings: ["Settings", "Your website, the services the tools use, and your account."],
  };
  const head = `<div class="pagehead"><div><h1>${heads[view][0]}</h1><p>${heads[view][1]}</p></div>${view === "dashboard" ? `<a class="btn" href="/reports">Open reports</a>` : ""}</div>`;
  const content =
    view === "mcp"
      ? `${accessPanel}${tokensSection}`
      : view === "settings"
        ? `${websiteSection}${connectionsSection(list)}${v.reports ? reportsSection(v.reports) : ""}${accountSection}`
        : view === "activity"
          ? logSection
          : `${stepsBox}${v.overview ?? ""}`;
  return appShell({
    account: a,
    active: view,
    title: `${heads[view][0]} · ${APP}`,
    main: `${head}${alert("ok", v.notice)}${alert("error", v.error)}<div class="work">${content}</div>`,
  });
}

export type HomeTab = "dashboard" | "mcp" | "settings" | "activity";
export type NavItem = HomeTab | "reports" | "automation-instagram" | "automation-facebook" | "automation-scheduler" | "automation-inbox" | "linkedin" | "competitors" | "reports-conversions" | "ai-visibility" | "link-in-bio" | "workspaces" | "ranks" | "business" | "client-reports";

const NAV_ICON: Record<NavItem, string> = {
  reports: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 15.5h14M4 13V9.5M8 13V5M12 13V8M16 13V3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  activity: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 9h3l2-5 4 10 2-5h3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  dashboard: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="2" width="6" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="10" y="2" width="6" height="4" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="10" y="8" width="6" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="2" y="11" width="6" height="5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`,
  mcp: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M6 2v4M12 2v4M4 6h10v3a5 5 0 0 1-10 0zM9 14v2.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  settings: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M9 1.8v2M9 14.2v2M1.8 9h2M14.2 9h2M3.9 3.9l1.4 1.4M12.7 12.7l1.4 1.4M3.9 14.1l1.4-1.4M12.7 5.3l1.4-1.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  "link-in-bio": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M7.5 10.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2L8.9 4.9M10.5 7.5a3 3 0 0 0-4.2 0L3.7 10.1a3 3 0 0 0 4.2 4.2l1.2-1.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  workspaces: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="2" width="6" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="10" y="2" width="6" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="2" y="10" width="6" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M13 10v6M10 13h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  ranks: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 15h14M4 12l3.5-4 3 2.5L15 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  business: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 7.5L4.5 3h9L15 7.5M3 7.5v8h12v-8M3 7.5h12M7.5 15.5v-4h3v4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  "client-reports": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M4.5 2h6l3 3v11h-9zM10.5 2v3h3M7 9.5h4.5M7 12.5h4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>`,
  linkedin: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="2" width="14" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5.6 8v4.6M5.6 5.4v.1M8.6 12.6V8M8.6 9.8c0-1.1.8-1.8 1.8-1.8s1.8.7 1.8 1.8v2.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  "automation-facebook": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="2" width="14" height="14" rx="4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12.2 5.6h-1.1c-1 0-1.6.6-1.6 1.6V16M7.3 9.6h4.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  "automation-instagram": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="2" width="14" height="14" rx="4" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="9" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="13" cy="5" r="1" fill="currentColor"/></svg>`,
  "automation-scheduler": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="3.5" width="14" height="12.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2 7.5h14M6 2v3M12 2v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  "automation-inbox": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 10.5l2-7h10l2 7v4.5H2zM2 10.5h4l1 2h4l1-2h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  competitors: `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 15.5h13M4.5 12.5V9M9 12.5V4.5M13.5 12.5V7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  "reports-conversions": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 15V9M7.5 15V5M12 15v-4M16 3l-4.5 4.5-2.5-2L3 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "ai-visibility": `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 2.5l1.6 3.9 3.9 1.6-3.9 1.6L9 13.5l-1.6-3.9L3.5 8l3.9-1.6z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M14 12.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor"/></svg>`,
};

/** The top bar's workspace picker: a plain form, so it works without scripts. Shown once there's more than one workspace. */
function workspaceSwitcher(w: WorkspaceBadge | undefined): string {
  if (!w || w.all.length < 2) return "";
  return `<form method="post" action="/workspaces/switch" class="wsswitch"><label class="sr" for="ws-pick">Workspace</label><select id="ws-pick" name="id">${w.all
    .map((x) => `<option value="${esc(x.id)}"${x.id === w.current.id ? " selected" : ""}>${esc(x.name)}</option>`)
    .join("")}</select><button class="btn" type="submit">Switch</button></form>`;
}


/** An icon with its label as a hover tooltip, for the narrow sidebar where the text is hidden. */
export const navIcon = (svg: string, label: string) => svg.replace(/^<svg([^>]*)>/, `<svg$1><title>${esc(label)}</title>`);

/** Per request: whether this browser asked for the narrow (icons only) sidebar. The dashboard handler sets it from a cookie. */
export const shellPrefs = new AsyncLocalStorage<{ navCollapsed: boolean }>();
export const NAV_COOKIE = "sw_nav";

const ICON_MENU = `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 5h12M3 9h12M3 13h12" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
const ICON_SHRINK = `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11 4l-5 5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_GROW = `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M7 4l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/**
 * The page's heading goes in the top bar, not above the content: takes the
 * <h1> (and the section name over it) out of the page's head. A page without
 * one shows its title.
 */
function liftHeading(main: string, title: string): { heading: string; main: string } {
  let heading = esc(title.replace(/ · [^·]*$/, ""));
  const rest = main.replace(/(<div class="(?:pagehead|ahead)"><div>)(?:<p class="small soft"[^>]*>[^<]*<\/p>)?<h1>([\s\S]*?)<\/h1>/, (_, open: string, h1: string) => {
    heading = h1;
    return open;
  });
  return { heading, main: rest };
}

/**
 * The frame every signed-in page shares (the app and the admin panel): the logo
 * over the sidebar, a top bar with the page's title, a sidebar that opens as a menu on phones and shrinks to icons on wider
 * screens, and the page. `nav` is the sidebar's links (trusted HTML).
 */
export function shellFrame(o: { title: string; nav: string; main: string; topRight: string; brandHref?: string; foot?: string }): string {
  const mini = shellPrefs.getStore()?.navCollapsed === true;
  const { heading, main } = liftHeading(o.main, o.title);
  return page(
    o.title,
    `<div class="app"><input type="checkbox" id="nav-open" class="navtoggle" aria-label="Show the menu"><div class="shell${mini ? " nav-mini" : ""}"><div class="sidebar"><div class="side-brand">${brand(o.brandHref ?? "/")}</div><nav class="sidenav" aria-label="Main">${o.nav}
      <form method="post" action="/ui/sidebar" class="collapse"><input type="hidden" name="nav" value="${mini ? "full" : "min"}"><button class="navbtn" type="submit" title="${mini ? "Show labels" : "Show icons only"}">${mini ? ICON_GROW : ICON_SHRINK}<span>${mini ? "Expand" : "Collapse"}</span></button></form></nav></div>
    <div class="col"><header class="mast topbar"><div class="mast-top"><div class="left"><label class="menu-btn" for="nav-open">${ICON_MENU}<span>Menu</span></label><h1>${heading}</h1></div><div class="right">${o.topRight}</div></div></header>
    <main class="main" id="main"><div class="wrap">${main}${o.foot ?? ""}</div></main></div></div></div>`,
  );
}

/** The signed-in layout: top bar, sidebar (Dashboard, Reports, Activity, MCP, Settings, clients, Growth, Automation, Insights) and the page. */
export function appShell(o: { account: Account; active: NavItem; title: string; main: string }): string {
  // The workspace in use, when the dashboard passed one (src/workspaces): individuals see no agency items.
  const ws = (o.account as Account & { workspace?: WorkspaceBadge }).workspace;
  const item = (id: NavItem, href: string, label: string, cls = "") =>
    `<a href="${href}"${cls ? ` class="${cls}"` : ""}${o.active === id ? ` aria-current="page"` : ""}>${navIcon(NAV_ICON[id], label.replace(/&amp;/g, "&"))}<span>${label}</span></a>`;
  return shellFrame({
    title: o.title,
    topRight: `${workspaceSwitcher(ws)}<form method="post" action="/logout" class="who"><span class="email">${esc(o.account.email)}</span><button class="btn" type="submit">Sign out</button></form>`,
    nav: `${item("dashboard", "/", "Dashboard")}${item("reports", "/reports", "Reports")}${item("activity", "/activity", "Activity")}${item("mcp", "/mcp-access", "MCP")}${item("settings", "/settings", "Settings")}${ws?.kind === "agency" ? item("workspaces", "/agency", "Clients &amp; team") : ws?.onTeam ? item("workspaces", "/agency", "Your clients") : ""}
      <span class="group" id="nav-growth">Growth</span>${item("link-in-bio", "/links", "Link-in-bio", "sub")}${item("ranks", "/ranks", "Rank tracker", "sub")}${item("business", "/business", "Business Profile", "sub")}${item("client-reports", "/reports/client", "Client reports", "sub")}
      <span class="group" id="nav-automation">Automation</span>${item("automation-instagram", "/automation/instagram", "Instagram", "sub")}${item("automation-facebook", "/automation/facebook", "Facebook", "sub")}${item("automation-scheduler", "/automation/instagram/scheduler", "Post scheduler", "sub")}${item("automation-inbox", "/automation/instagram/inbox", "Inbox", "sub")}
      <span class="group" id="nav-insights">Insights</span>${item("linkedin", "/linkedin", "LinkedIn", "sub")}${item("competitors", "/competitors", "Competitors", "sub")}${item("reports-conversions", "/conversions", "Post conversions", "sub")}${item("ai-visibility", "/ai-visibility", "AI visibility", "sub")}`,
    main: o.main,
    foot: `<p class="foot">Search Console, Analytics, Bing, PageSpeed, Clarity, IndexNow, DataForSEO, Instagram, Facebook Pages, LinkedIn Pages and Meta Ads, in Claude. <a href="/about">What SocioWeft does</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/data-deletion">Data deletion</a> · <a href="/contact">Contact</a></p>`,
  });
}
