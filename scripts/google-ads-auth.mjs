// One-time Google sign-in for the CRM's Google Ads connection. Run on your own computer:
//
//   node scripts/google-ads-auth.mjs [path to the client_secret_….json you downloaded]
//
// Without a path it uses the newest client_secret_*.json in Downloads. A browser opens; sign in
// with a Google user that can see the ad account and allow access. The refresh token is written
// to a text file next to the JSON (never printed): paste it into hPanel as GOOGLE_ADS_REFRESH_TOKEN,
// then delete both files. The OAuth client must be of type "Desktop app".
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import readline from 'node:readline';

const SCOPE = 'https://www.googleapis.com/auth/adwords';

function clientFile() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const dir = path.join(os.homedir(), 'Downloads');
  const found = fs
    .readdirSync(dir)
    .filter((f) => /^client_secret_.*\.json$/i.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!found) throw new Error(`No client_secret_….json in ${dir}. Download it from Google Cloud → Google Auth Platform → Clients, or pass its path.`);
  return found;
}

const file = clientFile();
const json = JSON.parse(fs.readFileSync(file, 'utf8'));
const client = json.installed ?? json.web;
if (!client?.client_id || !client?.client_secret) throw new Error(`${file} is not an OAuth client file.`);
if (!json.installed) console.log('Note: this is a "Web application" client. If Google says redirect_uri_mismatch, make a "Desktop app" client instead.');

const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const state = crypto.randomBytes(16).toString('hex');

const server = http.createServer();
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const redirect = `http://127.0.0.1:${server.address().port}`;
const url =
  'https://accounts.google.com/o/oauth2/v2/auth?' +
  new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirect,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });

// Terminals wrap long addresses and copying them breaks them: put it on the clipboard and in a file too.
const linkFile = path.join(path.dirname(file), 'google-signin-link.txt');
fs.writeFileSync(linkFile, url + '\n');
let copied = false;
try {
  const { execSync } = await import('node:child_process');
  execSync(process.platform === 'win32' ? 'clip' : process.platform === 'darwin' ? 'pbcopy' : 'xclip -selection clipboard', { input: url });
  copied = true;
} catch {
  // no clipboard tool: the file still has it
}
console.log('Opening Google sign-in in your browser.');
console.log(copied ? 'The sign-in link is also on your clipboard: paste it (Ctrl+V) wherever you need it.' : '');
console.log(`It is also saved in ${linkFile}\n`);
console.log('Signing in on your phone instead? Open the address there. After Allow, the phone shows an error page:');
console.log('copy that page\'s full address (it starts with http://127.0.0.1), bring it to this computer, paste it here and press Enter.\n');
exec(process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`);

const rl = readline.createInterface({ input: process.stdin });
const code = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('No answer from Google within 10 minutes. Run the command again.')), 10 * 60_000);
  // The address pasted from another device, when the browser here never came back.
  rl.on('line', (line) => {
    // Phones and chat apps wrap long addresses, add spaces or encode them again: undo all of that.
    const flat = line.replace(/\s+/g, '');
    const pick = (k) => {
      let v = new RegExp(`[?&]${k}=([^&#]+)`).exec(flat)?.[1] ?? null;
      for (let i = 0; v && /%[0-9A-Fa-f]{2}/.test(v) && i < 3; i++) v = decodeURIComponent(v);
      return v;
    };
    const got = pick('code');
    if (!got) return console.log(pick('error') ? `Google said: ${pick('error')}` : 'No sign-in code in that. Copy the whole address from the error page (http://127.0.0.1…).');
    if (pick('state') !== state) return console.log('That address is from an older try. Use the one from this run, or run the command again.');
    clearTimeout(timer);
    resolve(got);
  });
  server.on('request', (req, res) => {
    const q = new URL(req.url, redirect).searchParams;
    if (!q.get('code') && !q.get('error')) return res.end();
    const ok = q.get('state') === state && q.get('code');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(ok ? '<h2>Done. You can close this tab and go back to the terminal.</h2>' : `<h2>Sign-in did not finish: ${q.get('error') ?? 'wrong state'}</h2>`);
    clearTimeout(timer);
    if (ok) resolve(q.get('code'));
    else reject(new Error(`Google said: ${q.get('error') ?? 'state mismatch'}`));
  });
}).finally(() => {
  server.close();
  rl.close();
  fs.rmSync(linkFile, { force: true });
});

const res = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirect }),
});
const tok = await res.json();
if (!tok.refresh_token) {
  console.error(`Google refused the code: ${tok.error_description ?? tok.error ?? res.status}.`);
  console.error('Codes work once and only for a few minutes. Run the command again and paste the new address straight away.');
  process.exit(1);
}

const out = path.join(path.dirname(file), 'google-ads-refresh-token.txt');
fs.writeFileSync(
  out,
  [
    'Paste these into hPanel (Websites → the CRM site → Node.js → Environment variables), then delete this file and the client JSON.',
    '',
    `GOOGLE_ADS_CLIENT_ID=${client.client_id}`,
    `GOOGLE_ADS_CLIENT_SECRET=${client.client_secret}`,
    `GOOGLE_ADS_REFRESH_TOKEN=${tok.refresh_token}`,
    '',
  ].join('\n'),
);
console.log(`Signed in. The three values to paste are in:\n  ${out}`);
