// Réception locale uniquement. Lance une fixture MongoDB et un profil Edge temporaire.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..'), backend = path.resolve(root, '../backend');
const binary = process.env.MONGOMS_SYSTEM_BINARY;
const edge = process.env.S035_EDGE_BINARY || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const output = path.resolve(process.env.S04_VISUAL_DIR || path.join(backend, 'evidence-s04/visual'));
const marker = path.join(os.tmpdir(), 'cabunets-compat-ui.json');
if (!binary || !fs.existsSync(binary) || !fs.existsSync(edge) || fs.existsSync(marker)) throw Error('Binaire local requis ou fixture déjà active.');
fs.mkdirSync(output, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cabunets-s04-edge-'));
const env = {};
for (const k of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','USERPROFILE','HOME','ComSpec','COMSPEC','PATHEXT']) if (process.env[k]) env[k] = process.env[k];
const guard = path.join(backend, 'scripts/test-isolation.cjs').replaceAll('\\', '/');
const testEnv = { ...env, NODE_ENV: 'test', CABU_ISOLATED_TEST: '1', MONGOMS_SYSTEM_BINARY: binary,
  MONGOMS_VERSION: '7.0.24', MONGOMS_RUNTIME_DOWNLOAD: 'false', CABUNETS_UI_HOLD: '1', NODE_OPTIONS: '--require="' + guard + '"' };
const children = [];
function start(exe, args, cwd, childEnv, log) {
  const fd = fs.openSync(path.join(output, log), 'w');
  const child = spawn(exe, args, { cwd, env: childEnv, windowsHide: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd); children.push(child); return child;
}
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, timeout = 180000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch {} await delay(500); }
  throw Error('Délai dépassé : ' + label);
}
let ws;
async function main() {
  start(process.execPath, ['--test', 'tests/backend-compatibility.integration.cjs'], root, testEnv, 'fixture.log');
  await until(() => fs.existsSync(marker), 'fixture locale', 600000);
  start(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'tests/vite.s035.config.mjs', '--host', '127.0.0.1', '--port', '5187', '--strictPort'],
    root, { ...testEnv, CABUNETS_UI_HOLD: '0' }, 'vite.log');
  await until(async () => (await fetch('http://127.0.0.1:5187')).ok, 'Vite');
  const browser = start(edge, ['--headless=new', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], root, env, 'edge.log');
  const portFile = path.join(profile, 'DevToolsActivePort');
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]), 'Edge', 60000);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const page = targets.find(t => t.type === 'page'); if (!page) throw Error('Onglet de test absent.');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0; const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  let authenticated = false;
  ws.onmessage = event => {
    const m = JSON.parse(event.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result); }
    if (m.method === 'Fetch.requestPaused') {
      let local = false; try { const u = new URL(m.params.request.url); local = ['127.0.0.1', 'localhost'].includes(u.hostname) || u.protocol === 'data:' || u.protocol === 'blob:'; } catch {}
      send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', local ? { requestId: m.params.requestId } : { requestId: m.params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
    if (m.method === 'Network.responseReceived' && /\/api\/auth\/me$/.test(m.params.response.url) && m.params.response.status === 200)
      authenticated = true;
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;

  const pages = [
    ['client','/offres'], ['client','/client/achats'], ['client','/client/reclamations/new'],
    ['vendeur','/vendeur/offres'], ['vendeur','/vendeur/nouvelle-offre'], ['vendeur','/vendeur/orders'],
    ['admin','/admin/orders'], ['admin','/admin/reclamations']
  ];
  const clickAt = async (x,y) => {
    await send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
    await send('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1});
  };
  const results = []; let roleNow = '';
  for (const [role,route] of pages) {
    if (role !== roleNow) {
      authenticated = false;
      await send('Page.navigate',{url:'http://127.0.0.1:5187/__s035_bootstrap?role='+role});
      await until(()=>authenticated,'auth '+role,90000);
      await delay(1500); roleNow=role;
    }
    for (const width of [360,390,768,1280,1440]) {
      await send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      await send('Runtime.evaluate',{expression:'history.pushState({}, "", '+JSON.stringify(route)+'); dispatchEvent(new PopStateEvent("popstate")); window.scrollTo(0,0);'});
      await until(async()=>{
        const s=await evaluate('({path:location.pathname,text:document.body?.innerText||"",ready:document.readyState})');
        return s?.path===route && s.ready==='complete' && s.text.length>60 && !s.text.includes('Page introuvable');
      },route+' '+width,45000);
      await delay(700);
      const metrics=await evaluate('({width:innerWidth,documentWidth:document.documentElement.scrollWidth,bodyWidth:document.body.scrollWidth,heading:document.querySelector("h1")?.textContent||null,buttons:document.querySelectorAll("button").length,inputs:document.querySelectorAll("input,textarea").length})');
      let interaction=null;
      if (route==='/vendeur/nouvelle-offre') {
        const field=await evaluate('(() => { const el=[...document.querySelectorAll("input")].find(x=>x.inputMode==="numeric"); if(!el)return null; el.scrollIntoView({block:"center"});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
        if (!field) throw Error('Champ unités absent');
        await clickAt(field.x,field.y);
        await evaluate('(() => { const el=[...document.querySelectorAll("input")].find(x=>x.inputMode==="numeric"); el.focus(); el.select(); })()');
        await send('Input.insertText',{text:'250'});
        await delay(200);
        const value=await evaluate('[...document.querySelectorAll("input")].find(x=>x.inputMode==="numeric")?.value');
        if(value!=='250') throw Error('Saisie unités non conservée');
        interaction='Saisie unités vérifiée';
        await evaluate('document.activeElement?.blur(); window.scrollTo(0,0)');
      }
      if ([360,1280].includes(width)) {
        const shot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
        const file=route.slice(1).replaceAll('/','-')+'-'+width+'.png';
        fs.writeFileSync(path.join(output,file),Buffer.from(shot.data,'base64'));
        results.push({role,route,...metrics,interaction,screenshot:file});
      } else results.push({role,route,...metrics,interaction});
      if(metrics.documentWidth>width) throw Error('Débordement horizontal '+route+' '+width);
    }
  }
  fs.writeFileSync(path.join(output,'metrics.json'),JSON.stringify(results,null,2));
  await send('Browser.close').catch(()=>{});
}
main().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{
  ws?.close();
  for(const child of children.reverse()) if(child.exitCode===null) child.kill();
  await delay(1500);
  if(fs.existsSync(marker)) fs.unlinkSync(marker);
  try{fs.rmSync(profile,{recursive:true,force:true,maxRetries:3,retryDelay:500});}catch{}
});
