/**
 * Send gate: which local process may make the bridge talk to which chat.
 *
 * Every HTTP route except GET /health needs `Authorization: Bearer <token>`.
 * The token picks a caller in the policy file; a route that names a chat is
 * allowed only when that chat is on the caller's list; GET /messages (the
 * inbound queue) is allowed only to a caller with `"read": true`. Anything
 * else is refused with one JSON log line (`event: send_refused`).
 *
 * The policy lives OUTSIDE this checkout (default
 * ~/.config/wa-send-gate/policy.json, override WHATSAPP_SEND_GATE), so an
 * upgrade of the code never touches it. It holds no secrets, only sha256
 * hashes of the tokens:
 *
 *   {"callers": {"hermes": {"token_sha256": "<64 hex>", "chats": ["1@lid"], "read": true}}}
 *
 * States, re-read whenever the file changes (no restart needed):
 *   off     file absent: every request passes (the rollback: move the file away)
 *   on      file valid: the gate applies
 *   broken  file present but invalid: every gated request is refused (fail closed)
 */

import path from 'path';
import { readFileSync, statSync } from 'fs';
import { createHash, timingSafeEqual } from 'crypto';
import { expandWhatsAppIdentifiers, normalizeWhatsAppIdentifier } from './allowlist.js';

export const DEFAULT_POLICY_PATH = path.join(process.env.HOME || '~', '.config', 'wa-send-gate', 'policy.json');

const CALLER_KEYS = new Set(['token_sha256', 'chats', 'read']);

export function parsePolicy(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { state: 'broken', error: `invalid JSON: ${err.message}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { state: 'broken', error: 'policy must be an object' };
  }
  const extra = Object.keys(raw).filter((k) => k !== 'callers');
  if (extra.length) return { state: 'broken', error: `unknown key(s): ${extra.join(', ')}` };
  const callersRaw = raw.callers;
  if (!callersRaw || typeof callersRaw !== 'object' || Array.isArray(callersRaw) || !Object.keys(callersRaw).length) {
    return { state: 'broken', error: 'callers must be a non-empty object' };
  }
  const callers = [];
  const seen = new Set();
  for (const [name, c] of Object.entries(callersRaw)) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { state: 'broken', error: `caller ${name}: must be an object` };
    const bad = Object.keys(c).filter((k) => !CALLER_KEYS.has(k));
    if (bad.length) return { state: 'broken', error: `caller ${name}: unknown key(s): ${bad.join(', ')}` };
    const hash = String(c.token_sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return { state: 'broken', error: `caller ${name}: token_sha256 must be 64 hex chars` };
    if (seen.has(hash)) return { state: 'broken', error: `caller ${name}: token_sha256 reused` };
    seen.add(hash);
    if (!Array.isArray(c.chats) || c.chats.some((x) => typeof x !== 'string' || !x.trim())) {
      return { state: 'broken', error: `caller ${name}: chats must be a list of chat ids` };
    }
    if (c.read !== undefined && typeof c.read !== 'boolean') return { state: 'broken', error: `caller ${name}: read must be true/false` };
    callers.push({ name, hash: Buffer.from(hash, 'hex'), chats: c.chats.map((x) => x.trim()), read: c.read === true });
  }
  return { state: 'on', callers };
}

/** Comparable keys for a chat id. Groups compare whole; people go through the LID<->phone mapping files. */
export function chatKeys(chatId, sessionDir) {
  const raw = String(chatId || '').trim().toLowerCase();
  if (!raw) return new Set();
  if (raw.endsWith('@g.us')) return new Set([`g:${raw.replace(/:\d+@/, '@')}`]);
  if (!normalizeWhatsAppIdentifier(raw)) return new Set();
  return new Set(Array.from(expandWhatsAppIdentifiers(raw, sessionDir), (id) => `u:${id}`));
}

export function chatAllowed(chatId, allowedChats, sessionDir) {
  const wanted = chatKeys(chatId, sessionDir);
  if (!wanted.size) return false;
  for (const entry of allowedChats) {
    for (const key of chatKeys(entry, sessionDir)) {
      if (wanted.has(key)) return true;
    }
  }
  return false;
}

export function callerForAuthorization(policy, authorization) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(authorization || ''));
  if (!m || policy.state !== 'on') return null;
  const presented = createHash('sha256').update(m[1], 'utf8').digest();
  for (const c of policy.callers) {
    if (timingSafeEqual(presented, c.hash)) return c;
  }
  return null;
}

/** The chat a request would act on, or '' when the request names none. */
export function requestChat(req) {
  const p = String(req.path || '');
  if (req.method === 'GET' && p.startsWith('/chat/')) {
    try { return decodeURIComponent(p.slice('/chat/'.length)); } catch { return ''; }
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (typeof body.chatId === 'string' && body.chatId) return body.chatId;
  const jid = body.key && typeof body.key === 'object' ? body.key.remoteJid : '';
  return typeof jid === 'string' ? jid : '';
}

/**
 * Pure decision. Returns {allow, caller, status, reason}.
 * Unknown routes that name no chat are refused: a new send route added by an
 * upgrade stays shut until it is taught here, rather than silently open.
 */
export function decide(policy, req, sessionDir) {
  if (req.method === 'GET' && req.path === '/health') return { allow: true, caller: null };
  if (policy.state === 'off') return { allow: true, caller: null };
  if (policy.state !== 'on') return { allow: false, caller: null, status: 503, reason: 'policy_broken' };
  const caller = callerForAuthorization(policy, req.headers && req.headers.authorization);
  if (!caller) return { allow: false, caller: null, status: 401, reason: 'unknown_caller' };
  if (req.method === 'GET' && req.path === '/messages') {
    return caller.read
      ? { allow: true, caller: caller.name }
      : { allow: false, caller: caller.name, status: 403, reason: 'read_not_allowed' };
  }
  const chat = requestChat(req);
  if (!chat) return { allow: false, caller: caller.name, status: 403, reason: 'no_chat' };
  if (!chatAllowed(chat, caller.chats, sessionDir)) {
    return { allow: false, caller: caller.name, status: 403, reason: 'chat_not_allowed' };
  }
  return { allow: true, caller: caller.name };
}

/** Re-reads the policy only when the file's mtime/size changes. */
export function createPolicySource(policyPath, { onChange } = {}) {
  let stamp = null;
  let policy = { state: 'off' };
  return function current() {
    let next;
    try {
      const st = statSync(policyPath);
      next = `${st.mtimeMs}:${st.size}`;
      if (next !== stamp) policy = parsePolicy(readFileSync(policyPath, 'utf8'));
    } catch (err) {
      next = err && err.code === 'ENOENT' ? 'absent' : `error:${err && err.code}`;
      if (next !== stamp) {
        policy = next === 'absent' ? { state: 'off' } : { state: 'broken', error: `unreadable: ${err && err.code}` };
      }
    }
    if (next !== stamp) {
      stamp = next;
      if (onChange) onChange(policy);
    }
    return policy;
  };
}

export function createSendGate({ policyPath, sessionDir, log }) {
  const current = createPolicySource(policyPath, {
    onChange: (p) => log({
      event: 'send_gate',
      state: p.state,
      callers: p.state === 'on' ? p.callers.map((c) => c.name) : undefined,
      error: p.error,
    }),
  });
  const middleware = (req, res, next) => {
    const verdict = decide(current(), req, sessionDir);
    if (verdict.allow) return next();
    log({ event: 'send_refused', caller: verdict.caller, route: `${req.method} ${req.path}`, chatId: requestChat(req) || undefined, reason: verdict.reason });
    return res.status(verdict.status).json({ error: `send gate: ${verdict.reason}` });
  };
  const describe = (authorization) => {
    const p = current();
    const caller = callerForAuthorization(p, authorization);
    return { sendGate: p.state, sendGateCaller: caller ? caller.name : null };
  };
  return { middleware, describe };
}
