// drive_safe.mjs — NON-destructive end-to-end test: list_apps + run_app + job_status.
// No /interrupt, no /queue clear (those are left for the user / a deliberate run).
// Set TEST_APP to an installed app name to run it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = process.env.TEST_APP;
if (!APP) {
  console.log('Set TEST_APP to an installed app name to run the live end-to-end test.');
  process.exit(0);
}

const srv = spawn(process.execPath, ['comfy_native_apps.mjs'], { cwd: process.cwd() });
// Swallow pipe EPIPE after srv.kill() so the test exits on its own logic, not a crash.
for (const s of [srv.stdin, srv.stdout, srv.stderr]) s.on('error', () => {});
srv.stderr.on('data', (d) => process.stderr.write('[srv] ' + d));
let buf = '';
const pending = new Map();
srv.stdout.setEncoding('utf8');
srv.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
let n = 0;
const call = (method, params = {}) => new Promise((res) => { const id = ++n; pending.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const text = (r) => (r.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

const la = await call('tools/call', { name: 'list_apps', arguments: {} });
const catalog = JSON.parse(text(la));
const apps = catalog.apps;
console.log('### list_apps:', apps.length, 'apps ->',
  apps.map((a) => a.number + ':' + (a.name ?? 'unreadable')).join(' | '));

const sc = await call('tools/call', { name: 'get_app_params', arguments: { app: APP } });
const schema = JSON.parse(text(sc));
console.log('\n### get_app_params:', schema.name, '->',
  schema.inputs.length, 'params:', schema.inputs.map((i) => i.name + ':' + i.type).join(', '));

const seed = schema.inputs.find((i) => /^seed$/i.test(i.name));
const ra = await call('tools/call', { name: 'run_app', arguments: { app: APP, inputs: seed ? { seed: -1 } : {} } });
const content = ra.result?.content ?? [];
const txt = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const img = content.find((c) => c.type === 'image');
console.log('\n### run_app:'); console.log(txt);
if (img) {
  const out = path.join(os.tmpdir(), 'comfy_native_mcp_test.png');
  fs.writeFileSync(out, Buffer.from(img.data, 'base64'));
  console.log('  -> IMAGE OK, saved to', out, '(' + img.data.length + ' b64 chars, ' + img.mimeType + ')');
} else {
  console.log('  -> NO IMAGE RETURNED');
}

// A param placed at the top level (not in "inputs") must error, not run with defaults.
const bad = await call('tools/call', { name: 'run_app', arguments: { app: APP, width: 512 } });
const badOk = bad.result?.isError === true && /takes "app", "inputs", "wait_s" only/.test(text(bad));
console.log('\n### stray top-level field -> isError:', bad.result?.isError, '(expected true)');

const pidMatch = txt.match(/prompt_id ([0-9a-f-]{36})/);
if (pidMatch) {
  const js = await call('tools/call', { name: 'job_status', arguments: { prompt_id: pidMatch[1] } });
  console.log('\n### job_status(' + pidMatch[1] + '):'); console.log(text(js));
}

srv.kill();
setTimeout(() => process.exit(img && badOk ? 0 : 1), 200);
