import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';

import { parsePolicy, decide, chatAllowed, createSendGate } from './send_gate.js';

const sha = (t) => createHash('sha256').update(t).digest('hex');
const DM = '112450984751212@lid';
const PHONE = '14259414613';
const GROUP = '14252693038-1407863591@g.us';

function policyText() {
  return JSON.stringify({
    callers: {
      hermes: { token_sha256: sha('tok-hermes'), chats: [DM, GROUP], read: true },
      mochi: { token_sha256: sha('tok-mochi'), chats: [GROUP] },
      dayflow: { token_sha256: sha('tok-dayflow'), chats: [DM] },
    },
  });
}

function sessionWithMapping() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'send-gate-'));
  writeFileSync(path.join(dir, `lid-mapping-${PHONE}.json`), JSON.stringify('112450984751212'));
  writeFileSync(path.join(dir, 'lid-mapping-112450984751212_reverse.json'), JSON.stringify(PHONE));
  return dir;
}

const req = (method, p, { token, body } = {}) => ({
  method, path: p, body: body || {}, headers: token ? { authorization: `Bearer ${token}` } : {},
});

test('hermes may send to the DM and the family group, and read the queue', () => {
  const policy = parsePolicy(policyText());
  const s = sessionWithMapping();
  try {
    assert.equal(decide(policy, req('POST', '/send', { token: 'tok-hermes', body: { chatId: DM, message: 'x' } }), s).allow, true);
    assert.equal(decide(policy, req('POST', '/send', { token: 'tok-hermes', body: { chatId: GROUP, message: 'x' } }), s).allow, true);
    assert.equal(decide(policy, req('GET', '/messages', { token: 'tok-hermes' }), s).allow, true);
    // The DM addressed by phone JID resolves through the session's LID mapping.
    assert.equal(decide(policy, req('POST', '/send', { token: 'tok-hermes', body: { chatId: `${PHONE}@s.whatsapp.net`, message: 'x' } }), s).allow, true);
    assert.equal(decide(policy, req('POST', '/read', { token: 'tok-hermes', body: { key: { remoteJid: DM, id: 'A' } } }), s).allow, true);
    assert.equal(decide(policy, req('GET', `/chat/${encodeURIComponent(GROUP)}`, { token: 'tok-hermes' }), s).allow, true);
  } finally { rmSync(s, { recursive: true, force: true }); }
});

test('a chat not on the caller\'s list is refused', () => {
  const policy = parsePolicy(policyText());
  const v = decide(policy, req('POST', '/send', { token: 'tok-hermes', body: { chatId: '10944214208575@lid', message: 'x' } }), os.tmpdir());
  assert.deepEqual([v.allow, v.status, v.reason, v.caller], [false, 403, 'chat_not_allowed', 'hermes']);
  // Mochi is the family group only: not Kahran's DM.
  const m = decide(policy, req('POST', '/send-media', { token: 'tok-mochi', body: { chatId: DM, filePath: '/x.jpg' } }), os.tmpdir());
  assert.deepEqual([m.allow, m.reason], [false, 'chat_not_allowed']);
  assert.equal(decide(policy, req('POST', '/send-media', { token: 'tok-mochi', body: { chatId: GROUP, filePath: '/x.jpg' } }), os.tmpdir()).allow, true);
  // day-flow is the DM only: not the family group.
  assert.equal(decide(policy, req('POST', '/send', { token: 'tok-dayflow', body: { chatId: GROUP, message: 'x' } }), os.tmpdir()).allow, false);
  // A group id is not a person: digits of a group never match a DM entry.
  assert.equal(chatAllowed('14252693038@s.whatsapp.net', [GROUP], os.tmpdir()), false);
});

test('no token or an unknown token is refused, /health stays open', () => {
  const policy = parsePolicy(policyText());
  const none = decide(policy, req('POST', '/send', { body: { chatId: DM, message: 'x' } }), os.tmpdir());
  assert.deepEqual([none.allow, none.status, none.reason], [false, 401, 'unknown_caller']);
  assert.equal(decide(policy, req('POST', '/typing', { token: 'guess', body: { chatId: DM } }), os.tmpdir()).status, 401);
  assert.equal(decide(policy, req('GET', '/health'), os.tmpdir()).allow, true);
});

test('only a read caller may drain the inbound queue', () => {
  const policy = parsePolicy(policyText());
  const v = decide(policy, req('GET', '/messages', { token: 'tok-mochi' }), os.tmpdir());
  assert.deepEqual([v.allow, v.reason], [false, 'read_not_allowed']);
});

test('a route that names no chat is refused rather than let through', () => {
  const policy = parsePolicy(policyText());
  const v = decide(policy, req('POST', '/send-sticker', { token: 'tok-hermes', body: { jid: GROUP } }), os.tmpdir());
  assert.deepEqual([v.allow, v.reason], [false, 'no_chat']);
});

test('a broken policy fails closed; a typo is broken, not ignored', () => {
  assert.equal(parsePolicy('{').state, 'broken');
  assert.equal(parsePolicy(JSON.stringify({ callers: { a: { token_sha256: sha('t'), chat: [DM] } } })).state, 'broken');
  assert.equal(parsePolicy(JSON.stringify({ callers: { a: { token_sha256: 'short', chats: [DM] } } })).state, 'broken');
  const v = decide(parsePolicy('{'), req('POST', '/send', { token: 'tok-hermes', body: { chatId: DM } }), os.tmpdir());
  assert.deepEqual([v.allow, v.status], [false, 503]);
});

test('end to end through express: refusal is one log line, rollback is moving the file', async () => {
  const { default: express } = await import('express');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'send-gate-e2e-'));
  const policyPath = path.join(dir, 'policy.json');
  writeFileSync(policyPath, policyText());
  const lines = [];
  const gate = createSendGate({ policyPath, sessionDir: dir, log: (l) => lines.push(l) });
  const sent = [];
  const app = express();
  app.use(express.json());
  app.use(gate.middleware);
  app.post('/send', (r, s) => { sent.push(r.body.chatId); s.json({ success: true }); });
  app.get('/health', (r, s) => s.json({ status: 'connected', ...gate.describe(r.headers.authorization) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, token) => fetch(`${base}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await post({ chatId: DM, message: 'hi' }, 'tok-hermes')).status, 200);
    assert.equal((await post({ chatId: '999@lid', message: 'hi' }, 'tok-hermes')).status, 403);
    assert.equal((await post({ chatId: DM, message: 'hi' })).status, 401);
    assert.deepEqual(sent, [DM]);
    const refusals = lines.filter((l) => l.event === 'send_refused');
    assert.deepEqual(refusals.map((l) => l.reason), ['chat_not_allowed', 'unknown_caller']);
    assert.equal(refusals[0].caller, 'hermes');
    const health = await (await fetch(`${base}/health`, { headers: { authorization: 'Bearer tok-mochi' } })).json();
    assert.deepEqual([health.sendGate, health.sendGateCaller], ['on', 'mochi']);

    renameSync(policyPath, `${policyPath}.off`); // the rollback
    assert.equal((await post({ chatId: '999@lid', message: 'hi' })).status, 200);
    assert.equal((await (await fetch(`${base}/health`)).json()).sendGate, 'off');
    assert.deepEqual(lines.filter((l) => l.event === 'send_gate').map((l) => l.state), ['on', 'off']);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge.js mounts the gate before its first route and reports it on /health', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./bridge.js', import.meta.url), 'utf8');
  const mount = src.indexOf('app.use(sendGate.middleware);');
  const firstRoute = src.search(/app\.(get|post)\('/);
  assert.ok(mount > 0, 'gate middleware is not mounted');
  assert.ok(mount < firstRoute, 'gate middleware must come before every route');
  assert.ok(src.includes('...sendGate.describe(req.headers.authorization)'), '/health no longer reports the gate');
});
