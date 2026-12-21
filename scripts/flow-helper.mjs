// Kochin Jerky Flow helper: runs on the owner's PC while Claude in Chrome makes clips in Google Flow.
//  1. Keeps C:\KochinJerky\Flow\refs filled with the character sheets and pack pictures, under the
//     names the runner page uses (toro-1.png, pack-....jpg).
//  2. Watches the Downloads folder. Each new video that finishes downloading is uploaded to the
//     shot being made, then moved to C:\KochinJerky\Flow\clips.
//
// Setup, once: put helper.json in C:\KochinJerky\Flow with
//   { "crm": "https://your-crm-address", "key": "kjr_..." }
// (the key comes from Content → Video → Auto → Make a runner key). Keep that file private.
// Run:  node scripts/flow-helper.mjs      (stop with Ctrl+C)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const HOME = process.env.KJ_FLOW_DIR || 'C:\\KochinJerky\\Flow';
const REFS = path.join(HOME, 'refs');
const CLIPS = path.join(HOME, 'clips');
const NOT_USED = path.join(CLIPS, 'not-uploaded');
const TYPES = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

const log = (...a) => console.log(new Date().toLocaleTimeString('en-IN'), ...a);

function readConfig() {
  const file = path.join(HOME, 'helper.json');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ crm: 'https://your-crm-address', key: 'paste the runner key here' }, null, 2));
    console.error(`Made ${file}. Open it, put in the CRM address and the runner key, then run this again.`);
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!/^https?:\/\//.test(cfg.crm || '') || !String(cfg.key || '').startsWith('kjr_')) {
    console.error(`${file} needs "crm" (the address, starting https://) and "key" (starting kjr_).`);
    process.exit(1);
  }
  return { crm: cfg.crm.replace(/\/+$/, ''), key: cfg.key, downloads: cfg.downloads || path.join(os.homedir(), 'Downloads') };
}

const cfg = readConfig();
const auth = { authorization: `Bearer ${cfg.key}` };
const api = (p, init = {}) => fetch(`${cfg.crm}/api/runner${p}`, { ...init, headers: { ...auth, ...(init.headers || {}) } });

async function syncRefs() {
  const res = await api('/refs');
  if (!res.ok) throw new Error(`refs: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const refs = await res.json();
  let got = 0;
  for (const r of refs) {
    const dest = path.join(REFS, r.name);
    if (fs.existsSync(dest)) continue;
    const f = await api(`/refs/${encodeURIComponent(r.name)}`);
    if (!f.ok) continue;
    fs.writeFileSync(dest, Buffer.from(await f.arrayBuffer()));
    got++;
  }
  if (got) log(`Saved ${got} new reference picture(s) in ${REFS}`);
}

/** Video files seen in Downloads: name -> last size, so we upload only once it stops growing. */
const seen = new Map();
const done = new Set();
const started = Date.now();

async function upload(file) {
  const ext = path.extname(file).toLowerCase();
  const size = fs.statSync(file).size;
  const res = await api('/clip', {
    method: 'POST',
    headers: { 'content-type': TYPES[ext], 'content-length': String(size) },
    body: Readable.toWeb(fs.createReadStream(file)),
    duplex: 'half',
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok) {
    const dest = path.join(CLIPS, body.file_name || path.basename(file));
    fs.renameSync(file, fs.existsSync(dest) ? dest.replace(/(\.\w+)$/, `-${Date.now()}$1`) : dest);
    log(`Uploaded ${path.basename(file)} to shot ${body.shot_no} (run ${body.id}). Saved as ${path.basename(dest)}`);
  } else if (res.status === 409 || res.status === 413 || res.status === 415) {
    fs.renameSync(file, path.join(NOT_USED, path.basename(file)));
    log(`Not uploaded: ${body.error || res.status}. Moved to ${NOT_USED}`);
  } else {
    throw new Error(`${res.status} ${body.error || ''}`);
  }
}

async function watch() {
  for (const name of fs.readdirSync(cfg.downloads)) {
    const ext = path.extname(name).toLowerCase();
    if (!TYPES[ext]) continue;
    const file = path.join(cfg.downloads, name);
    if (done.has(file)) continue;
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.mtimeMs < started) continue; // only clips downloaded since the helper started
    if (seen.get(file) !== st.size) {
      seen.set(file, st.size); // still downloading, or just appeared: check again next round
      continue;
    }
    done.add(file);
    try {
      await upload(file);
    } catch (e) {
      done.delete(file);
      log(`Upload failed, will retry: ${e.message}`);
    }
  }
}

fs.mkdirSync(REFS, { recursive: true });
fs.mkdirSync(NOT_USED, { recursive: true });
const ping = await api('/ping').catch((e) => ({ ok: false, statusText: e.message }));
if (!ping.ok) {
  console.error(`Can't reach the CRM at ${cfg.crm} with this key (${ping.status ?? ''} ${ping.statusText}). Check helper.json.`);
  process.exit(1);
}
log(`Connected. ${(await ping.json()).queue} shot(s) queued. Watching ${cfg.downloads}. Leave this window open.`);
await syncRefs().catch((e) => log(`Couldn't fetch pictures: ${e.message}`));
setInterval(() => syncRefs().catch((e) => log(`Couldn't fetch pictures: ${e.message}`)), 120_000);
setInterval(() => watch().catch((e) => log(e.message)), 4_000);
