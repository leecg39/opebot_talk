// peers-bridge v0.5.1 same-origin HTTP & SSE client.
// Shares localStorage token key ('peers_bridge.token') with /dashboard; never puts token in page URL.

const TOKEN_KEY = 'peers_bridge.token';
const THEME_KEY = 'peers_bridge.theme';
const AUTOREAD_KEY = 'peers_bridge.talk_autoread';

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setToken(val) {
  const clean = String(val || '').trim();
  try {
    if (clean) localStorage.setItem(TOKEN_KEY, clean);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
  return clean;
}

export function getStoredTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === 'dark' || v === 'light') return v;
  } catch {}
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function setStoredTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, theme === 'dark' ? 'dark' : 'light');
  } catch {}
}

export function getAutoRead() {
  try {
    return localStorage.getItem(AUTOREAD_KEY) === '1';
  } catch {
    return false;
  }
}

export function setAutoRead(on) {
  try {
    localStorage.setItem(AUTOREAD_KEY, on ? '1' : '0');
  } catch {}
}

export function authHeaders(extra = {}) {
  const h = { ...extra };
  const tok = getToken();
  if (tok) h['Authorization'] = 'Bearer ' + tok;
  return h;
}

export async function apiFetch(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = authHeaders(opts.headers || {});
  if (opts.body && typeof opts.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(path, {
    ...opts,
    method,
    headers,
    credentials: 'same-origin',
  });
  const ct = resp.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await resp.json().catch(() => ({})) : await resp.text().catch(() => '');
  if (!resp.ok) {
    const msg = (data && typeof data === 'object' && (data.message || data.error)) || `HTTP ${resp.status}`;
    const err = new Error(String(msg));
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function fetchSnapshot() {
  return apiFetch('/api/snapshot');
}

export function fetchVoiceConfig() {
  return apiFetch('/api/voice/config').catch(() => ({}));
}

export function fetchRoomMessages(roomId, limit = 60, beforeId = null) {
  const params = new URLSearchParams();
  if (roomId && roomId !== 'history') params.set('room_id', roomId);
  params.set('limit', String(limit));
  if (beforeId != null && beforeId > 0) params.set('before_id', String(beforeId));
  return apiFetch('/api/messages?' + params.toString());
}

export function postMessage(body) {
  return apiFetch('/api/messages', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function cancelQueuedMessage(messageId) {
  return apiFetch('/api/messages/' + encodeURIComponent(String(messageId)), {
    method: 'DELETE',
  });
}

export function interruptPeer(peerId, roomId = null) {
  return apiFetch('/api/peers/' + encodeURIComponent(String(peerId)) + '/interrupt', {
    method: 'POST',
    body: JSON.stringify(roomId ? { room_id: roomId } : {}),
  });
}

export function patchPeer(peerId, body) {
  return apiFetch('/api/peers/' + encodeURIComponent(String(peerId)), {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export function createChatRoom({ id, name, members, bot_relay = false }) {
  const payload = { name, members, bot_relay: Boolean(bot_relay) };
  if (id) payload.id = id;
  return apiFetch('/api/rooms', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function patchChatRoom(roomId, body) {
  return apiFetch('/api/rooms/' + encodeURIComponent(String(roomId)), {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export function deleteChatRoom(roomId) {
  return apiFetch('/api/rooms/' + encodeURIComponent(String(roomId)), {
    method: 'DELETE',
  });
}

export async function uploadAttachment(file, fromId = '') {
  const fd = new FormData();
  fd.append('file', file, file.name);
  if (fromId) fd.append('from_id', fromId);
  const resp = await fetch('/api/attachments', {
    method: 'POST',
    headers: authHeaders(),
    body: fd,
    credentials: 'same-origin',
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.message || data.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return data;
}

export async function fetchAttachmentResponse(id, inline = false) {
  const q = inline ? '?inline=1' : '';
  const resp = await fetch('/api/attachments/' + encodeURIComponent(String(id)) + q, {
    headers: authHeaders(),
    credentials: 'same-origin',
  });
  if (!resp.ok) {
    const err = new Error(`첨부 불러오기 실패 (HTTP ${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return resp;
}

export function requestCallToken(peerId, roomId, language = 'ko') {
  return apiFetch('/api/voice/call/token', {
    method: 'POST',
    body: JSON.stringify({
      peer_id: peerId,
      room_id: roomId || ('direct:' + peerId),
      language,
    }),
  });
}

export async function transcribeAudioBlob(blob, language = 'ko') {
  const headers = authHeaders({ 'Content-Type': blob.type || 'audio/webm' });
  const resp = await fetch('/api/voice/transcribe?language=' + encodeURIComponent(language), {
    method: 'POST',
    headers,
    body: blob,
    credentials: 'same-origin',
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.message || data.error || `HTTP ${resp.status}`);
  }
  return String(data.text || '').trim();
}

export async function fetchTtsAudioBlob(text, { peerId = '', voice = '', language = 'ko', signal } = {}) {
  const body = { text, language, stream: true };
  if (peerId) body.peer_id = peerId;
  if (voice) body.voice = voice;
  const resp = await fetch('/api/voice/tts', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal,
    credentials: 'same-origin',
  });
  if (!resp.ok) {
    const errObj = await resp.json().catch(() => ({}));
    throw new Error(errObj.message || errObj.error || `HTTP ${resp.status}`);
  }
  return resp.blob();
}

export function openHubStream({ onOpen, onSnapshot, onMessage, onError }) {
  const tok = getToken();
  const url = '/api/stream' + (tok ? '?token=' + encodeURIComponent(tok) : '');
  const es = new EventSource(url);
  es.onopen = () => onOpen && onOpen();
  es.addEventListener('snapshot', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      onSnapshot && onSnapshot(data);
    } catch {}
  });
  es.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      onMessage && onMessage(msg);
    } catch {}
  });
  es.onerror = (ev) => onError && onError(ev);
  return es;
}
