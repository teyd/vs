/** Zero-dependency static document constants and the bare self-refreshing loading shell. */

export const NO_STORE = "no-store";
/** For Workers Cache and browsers. No `s-maxage` or `must-revalidate`: they would forbid serving stale. */
export const CACHE_STATIC = "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400";
export const CACHE_LIVE = "public, max-age=60, stale-while-revalidate=30, stale-if-error=300";
export const CACHE_MATCH = "public, max-age=300, stale-while-revalidate=3600, stale-if-error=3600";

export const STYLE = `:root{color-scheme:dark;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;line-height:1.5}
body{max-width:62rem;margin:0 auto;padding:0 max(1rem,env(safe-area-inset-right)) 2rem max(1rem,env(safe-area-inset-left));overflow-wrap:break-word}
h1{font-size:1.5rem;margin:1.5rem 0 .5rem;text-wrap:balance}
h2{font-size:1.15rem;margin:2rem 0 .5rem}
nav ul,.links{display:flex;flex-wrap:wrap;gap:0 1rem;list-style:none;margin:0;padding:.75rem 0}
[aria-current=page]{font-weight:700;text-decoration:none}
a{touch-action:manipulation}
a:hover{text-decoration-thickness:2px}
:focus-visible{outline:2px solid #fc6;outline-offset:2px}
.skip{position:absolute;left:-999rem}
.skip:focus{position:static}
input,select,button{font:inherit;padding:.25rem .5rem;max-width:100%}
.board{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;margin:1rem 0}
.board input{width:7ch}
.history-filter{display:flex;align-items:center;gap:.75rem}
.history-filter select{min-width:0}
tr#position{scroll-margin-top:30vh;background:#493914;color:#fc6}
tr#position a{color:inherit}
.scroll{overflow-x:auto}
summary{cursor:pointer}
nav details{margin-bottom:.75rem}
@media(max-width:40rem){
[aria-label="Queues"] table,[aria-label="Agent mastery"] table,[aria-label="Premier history"] table,[aria-label="Recent accolades"] table{font-size:.875rem}
[aria-label="Queues"] th{white-space:normal}
[aria-label="Queues"] td{vertical-align:top}
[aria-label="Queues"] summary{white-space:nowrap}
[aria-label="Recent accolades"] td:first-child{width:12ch}
th,td{padding:.25rem}
main section :is(th,td):first-child{position:sticky;left:0;background:Canvas}
[aria-label$="scoreboard"] td:first-child{min-width:14ch;max-width:14ch;white-space:normal;overflow-wrap:anywhere}
[aria-label$="scoreboard"] td a span{display:inline-block}
[aria-labelledby=acts] table,[aria-labelledby=matches] table{font-size:.875rem}}
table{border-collapse:collapse;width:100%;white-space:nowrap}
th,td{padding:.25rem .5rem;text-align:left;border-bottom:1px solid #444}
.wrap{white-space:normal}
.n{text-align:right;font-variant-numeric:tabular-nums}
.win{color:#8d8}
.error{display:block}
.loss{color:#f99}
.notice{border:1px dashed #fc6;padding:.25rem .75rem}
figure{margin:1rem 0 1.25rem}
figcaption{margin-bottom:.5rem}
figure svg{display:block;box-sizing:border-box;padding:0 .25rem 0 6ch;overflow:visible;font-size:.875rem}
.key{display:flex;flex-wrap:wrap;gap:0 1.25rem;margin:.25rem 0;font-size:.875rem}
figure details{font-size:.875rem;color:#999}
.trend figcaption{font-weight:bold;margin:1.75rem 0 .25rem}
.trend div.key,.strips .gap{color:#bbb}
.strips{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:1.5rem 1rem;margin:1rem 0}
.strips svg{padding:0;overflow:hidden}
.strips>svg{border-bottom:1px solid #444}
.strips text:not([fill]){fill:currentColor;font-weight:bold;stroke:Canvas;stroke-width:5px;paint-order:stroke}
@media(max-width:40rem){[aria-labelledby=acts] :is(th,td){padding:.25rem}}
.amber{color:#fc6}
.blue{color:LinkText}
figure svg[width]:not([width="100%"]){max-width:100%;padding-inline:51px 4px}
.pins{display:grid;grid-template-columns:repeat(12,minmax(0,30px));justify-content:start;text-align:center}
.pins>div>div>div{line-height:1}
dl{display:grid;grid-template-columns:max-content 1fr;gap:0 1rem}
dd{margin:0}
footer{margin-top:3rem;border-top:1px solid #444}
@view-transition{navigation:auto}
@media (prefers-reduced-motion:reduce){@view-transition{navigation:none}}`;

/** Precomputed SHA-256 of `STYLE` (verified by test/pages.test.ts) so cold isolates skip WebCrypto on headers. */
export const STYLE_HASH = "fMS2p+xrhwEKcGkQ6zOoDHcNB7nzEjboboAo0kX9RU4=";

/** Tiny self-stopping poller emitted only while Name history is checking/probing/refining. Updates section in place, no reload. */
export const NAME_POLL_SCRIPT =
  '(()=>{let s=document.querySelector("[data-names-url]"),d=2500;if(!s)return;let u=s.dataset.namesUrl,go=()=>{fetch(u,{headers:{accept:"text/html"},cache:"no-store"}).then(r=>r.ok?r.text():Promise.reject()).then(t=>{d=2500;let x=document.createElement("div");x.innerHTML=t;let n=x.firstElementChild;if(!n)return;s.innerHTML=n.innerHTML;let st=n.dataset.namesState||"";s.dataset.namesState=st;if(st==="checking"||st==="probing"||st==="refining")setTimeout(go,d)}).catch(()=>{d=Math.min(d*2,20000);setTimeout(go,d)})};setTimeout(go,d)})()';

/** Precomputed SHA-256 of `NAME_POLL_SCRIPT` (verified by test/name-history.test.ts). */
export const NAME_POLL_SCRIPT_HASH = "mvJun01AkQ0FbWrBheUpnHqS6LCbGwEZqFKyhwWhw3Y=";

export const NAV_HTML =
  '<header><a class="skip" href="#main">Skip to content</a><nav aria-label="Site"><ul>' +
  '<li><a href="/">Player search</a></li>' +
  '<li><a href="/leaderboard/eu">Leaderboard</a></li>' +
  '<li><a href="/premier">Premier</a></li>' +
  "</ul></nav></header>";

export const FOOTER_HTML =
  '<footer><p class="links"><a href="/status/eu">Status</a><a href="/about">About &amp; privacy</a></p>' +
  "<p>This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games.</p>" +
  '<p>Data from the unofficial <a href="https://docs.henrikdev.xyz/" rel="noreferrer">HenrikDev API</a>.</p></footer>';

/** Bare self-refreshing loading page shown only when no cached HTML (fresh or stale) exists yet. */
export const LOADING_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta name="theme-color" content="#121212">' +
  '<meta http-equiv="refresh" content="2">' +
  '<link rel="icon" href="data:,">' +
  "<title>Loading…</title>" +
  `<style>${STYLE}</style></head><body><div>${NAV_HTML}` +
  '<main id="main"><h1>Loading…</h1><p>Fetching data, this page refreshes itself.</p></main>' +
  `${FOOTER_HTML}</div></body></html>`;

const ESC_TEXT = /[&<>]/g;
const ESC_ATTR = /[&<>"]/g;
const ESC_MAP: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escText = (s: string) => (ESC_TEXT.test(s) ? s.replace(ESC_TEXT, (c) => ESC_MAP[c]!) : s);
const escAttr = (s: string) => (ESC_ATTR.test(s) ? s.replace(ESC_ATTR, (c) => ESC_MAP[c]!) : s);

const staticDoc = (title: string, description: string, mainHtml: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#121212"><link rel="icon" href="data:,"><title>${escText(title)}</title><meta name="description" content="${escAttr(description)}"><style>${STYLE}</style></head><body><div>${NAV_HTML}<main id="main">${mainHtml}</main>${FOOTER_HTML}</div></body></html>`;

export interface StaticReply {
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export const statusPageHtml = (
  status: number,
  title: string,
  text: string,
  headers?: Readonly<Record<string, string>>,
): StaticReply => ({
  status,
  body: staticDoc(
    title,
    text,
    `<h1>${escText(title)}</h1><p>${escText(text)}</p><p><a href="/">Search for a player</a></p>`,
  ),
  ...(headers ? { headers } : {}),
});

export const homeErrorHtml = (
  value: string,
  error: string,
  status = 400,
  headers?: Readonly<Record<string, string>>,
): StaticReply => ({
  status,
  body: staticDoc(
    "Check your search",
    "Look up a Valorant player's rank, rating history and recent matches.",
    `<h1>Valorant player stats</h1>` +
      `<p>Enter a Riot ID as name#tag to see rank, rating history and recent matches.</p>` +
      `<form action="/search" method="get">` +
      `<p><label for="riot-id">Riot ID</label><br>` +
      `<input id="riot-id" name="riot-id" type="text" required placeholder="name#tag" maxlength="80" autocomplete="off" autocapitalize="off" spellcheck="false" aria-invalid="true" aria-describedby="riot-id-error" autofocus value="${escAttr(value)}">` +
      `<span role="alert" id="riot-id-error" class="loss error">${escText(error)}</span></p>` +
      `<p><button type="submit">Search player</button></p></form>`,
  ),
  ...(headers ? { headers } : {}),
});

const PREMIER_REGIONS: ReadonlyArray<readonly [string, string]> = [
  ["na", "North America"],
  ["eu", "Europe"],
  ["ap", "Asia Pacific"],
  ["kr", "Korea"],
  ["br", "Brazil"],
  ["latam", "Latin America"],
];

export const premierErrorHtml = (name: string, tag: string, region: string, status: number): StaticReply => {
  const alert =
    status === 404
      ? "Team not found. Check the exact name, tag and region."
      : "Enter a team name, a tag of up to 8 letters or digits and a valid region.";
  const options = PREMIER_REGIONS.map(
    ([r, label]) => `<option value="${r}"${region === r ? " selected" : ""}>${label}</option>`,
  ).join("");
  return {
    status,
    body: staticDoc(
      "Premier team search",
      "Find a Premier team by name, tag and region.",
      `<h1>Premier team search</h1>` +
        `<p class="loss" role="alert">${alert}</p>` +
        `<form action="/premier/search" method="get">` +
        `<p><label for="name">Team name</label><br><input type="text" required autocomplete="off" spellcheck="false" maxlength="64" id="name" name="name" value="${escAttr(name)}"></p>` +
        `<p><label for="tag">Tag</label><br><input type="text" required autocomplete="off" spellcheck="false" maxlength="16" id="tag" name="tag" value="${escAttr(tag)}"></p>` +
        `<p><label for="region">Region</label><br><select id="region" name="region">${options}</select></p>` +
        `<button type="submit">Find team</button></form>`,
    ),
  };
};
