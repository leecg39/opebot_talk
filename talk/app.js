// 오픈봇 Talk — Main Application (UI-SPEC v2: D1–D11, Stage 1 + Stage 2 + Stage 3)

import {
  getToken,
  setToken,
  getStoredTheme,
  setStoredTheme,
  getAutoRead,
  setAutoRead,
  fetchSnapshot,
  fetchVoiceConfig,
  fetchRoomMessages,
  postMessage,
  cancelQueuedMessage,
  interruptPeer,
  patchPeer,
  createChatRoom,
  patchChatRoom,
  deleteChatRoom,
  uploadAttachment,
  fetchAttachmentResponse,
  transcribeAudioBlob,
  fetchTtsAudioBlob,
  openHubStream,
} from './api.js';
import { escHtml, renderMarkdown, cleanTextForSpeech, countVisualLines } from './markdown.js';
import { CallController, formatMmSs, formatElapsedKo } from './call.js';

const READ_STORAGE_KEY = 'peers_bridge.talk_read_ids';
const VOICE_MSG_KEY = 'peers_bridge.talk_voice_msg_ids';
const AVATAR_COLORS = ['#2F7DE1', '#0E8F6A', '#C96F3B', '#4B6BE8', '#B9547A', '#8B6FD6', '#178A8A', '#2B8A4E'];

const $ = (id) => document.getElementById(id);

const state = {
  snapshot: null,
  voiceConfig: {},
  hubConnected: false,
  authRequired: false,
  activeRoomId: 'all',
  filter: 'all', // 'all' | 'turn' | 'busy'
  searchQuery: '',
  autoRead: getAutoRead(),

  // Work elapsed clock: peerId -> { startedAtMs: number, isPlus: boolean }
  workClock: new Map(),
  seenInitialSnapshot: false,

  // Room message caches & pagination
  roomMessages: new Map(), // roomId -> Message[]
  roomMeta: new Map(),     // roomId -> { hasMore, oldestId, loading, loaded }
  optimistic: [],          // { clientId, roomId, text, toId, toIds, attachments, replyToId, sentAt, status: 'sending'|'failed', error? }
  expandedMsgIds: new Set(),

  // Unread tracking: roomId -> lastReadMessageId
  readIds: loadJsonStorage(READ_STORAGE_KEY, {}),
  // Voice call message tags: Set<number>
  voiceMsgIds: new Set(loadJsonStorage(VOICE_MSG_KEY, [])),
  // Call dividers per room: roomId -> [{ kind: 'start'|'end', ts, label, active? }]
  callMarks: new Map(),

  // Composer state
  pendingAttachments: [], // { id, name, size, mime }
  replyTo: null,          // { id, senderName, text }
  broadcastConfirmUntil: 0,
  broadcastTimer: null,
  mentionMatches: [],
  mentionIndex: 0,

  // Dictation in composer
  dictating: false,
  dictRec: null,
  dictMediaRec: null,
  dictStream: null,
  dictChunks: [],

  // Inline message TTS playback
  msgAudio: null,
  msgAudioUrl: '',
  msgTtsKey: '',

  // Group editor
  editingGroupId: null,

  // SSE handle
  stream: null,
  reconnectTimer: null,
};

function loadJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJsonStorage(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {}
}

function hashColor(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

function peerName(p) {
  if (!p) return '알 수 없음';
  return String(p.display_name || p.alias || p.id);
}

function shortName(name) {
  const s = String(name || '?').trim();
  if (!s) return '?';
  if (/^[A-Za-z0-9]/.test(s)) return s.slice(0, 2);
  return s.slice(0, 1);
}

function formatClock(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function formatDayKey(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatDayLabel(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const wk = ['일', '월', '화', '수', '목', '금', '토'][d.getDay()];
  const md = `${d.getMonth() + 1}월 ${d.getDate()}일 (${wk})`;
  if (formatDayKey(iso) === formatDayKey(now.toISOString())) return `오늘 · ${md}`;
  const yest = new Date(now.getTime() - 86400_000);
  if (formatDayKey(iso) === formatDayKey(yest.toISOString())) return `어제 · ${md}`;
  return `${d.getFullYear()}년 ${md}`;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function showToast(msg, duration = 2600) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, duration);
}

// ── Snapshot Selectors ───────────────────────────────────────────────────────

function allPeers() {
  return Array.isArray(state.snapshot?.peers) ? state.snapshot.peers : [];
}

function peerById(id) {
  return allPeers().find((p) => p.id === id) || null;
}

function mePeer() {
  return allPeers().find((p) => String(p.role || '').toLowerCase() === 'human') || null;
}

function isHumanSender(fromId) {
  if (!fromId) return false;
  if (fromId === 'dashboard') return true;
  const p = peerById(fromId);
  return Boolean(p && String(p.role || '').toLowerCase() === 'human');
}

function hostPeers() {
  return allPeers().filter((p) => p.kind === 'openbot-host');
}

function agentPeers() {
  return allPeers().filter((p) => String(p.role || '').toLowerCase() !== 'human' && p.kind !== 'openbot-host');
}

function serverNameOf(peer) {
  if (!peer) return '';
  if (peer.host_id) {
    const host = peerById(peer.host_id);
    if (host) return peerName(host);
  }
  return '기타';
}

function serverOnlineOf(peer) {
  if (!peer || !peer.host_id) return peer?.status === 'online';
  const host = peerById(peer.host_id);
  return host ? host.status === 'online' : peer.status === 'online';
}

function serverGroups() {
  return Array.isArray(state.snapshot?.rooms) ? state.snapshot.rooms : [];
}

function globalMaxMsgId() {
  let max = 0;
  for (const m of state.snapshot?.recent_messages || []) {
    if (Number(m.id) > max) max = Number(m.id);
  }
  for (const list of state.roomMessages.values()) {
    for (const m of list) {
      if (Number(m.id) > max) max = Number(m.id);
    }
  }
  return max;
}

function getWorkElapsed(peerId, nowMs = state.renderNowMs || Date.now()) {
  const entry = state.workClock.get(peerId);
  if (!entry) return null;
  const sec = Math.max(0, Math.floor((nowMs - entry.startedAtMs) / 1000));
  return { sec, isPlus: entry.isPlus };
}

function updateWorkClocksFromSnapshot(snap) {
  const peers = Array.isArray(snap?.peers) ? snap.peers : [];
  const now = Date.now();
  const seenIds = new Set();
  for (const p of peers) {
    if (String(p.role || '').toLowerCase() === 'human' || p.kind === 'openbot-host') continue;
    seenIds.add(p.id);
    if (p.activity === 'working') {
      if (!state.workClock.has(p.id)) {
        state.workClock.set(p.id, {
          startedAtMs: now,
          isPlus: !state.seenInitialSnapshot,
        });
      }
    } else {
      state.workClock.delete(p.id);
    }
  }
  for (const id of [...state.workClock.keys()]) {
    if (!seenIds.has(id)) state.workClock.delete(id);
  }
  state.seenInitialSnapshot = true;
}

// ── Message Merging & Room Filtering ─────────────────────────────────────────

function mergeById(a, b) {
  const map = new Map();
  for (const m of [...(a || []), ...(b || [])]) {
    if (!m || typeof m !== 'object') continue;
    if (m.id != null) map.set(Number(m.id), m);
  }
  return [...map.values()].sort((x, y) => Number(x.id) - Number(y.id));
}

function messageBelongsToRoom(m, roomId) {
  if (!m) return false;
  if (roomId === 'history') return true;
  const explicit = String(m.room_id || '').trim();
  if (roomId === 'all') return explicit === 'all';
  if (roomId.startsWith('grp:')) return explicit === roomId;
  if (roomId.startsWith('direct:')) {
    const pid = roomId.slice(7);
    if (explicit === roomId) return true;
    if (!explicit) {
      const target = peerById(pid);
      const ids = target?.host_id ? [pid, target.host_id] : [pid];
      return (
        (ids.includes(m.from_id) && isHumanSender(m.to_id)) ||
        (isHumanSender(m.from_id) && ids.includes(m.to_id))
      );
    }
  }
  return false;
}

function messagesForRoom(roomId) {
  const recent = Array.isArray(state.snapshot?.recent_messages) ? state.snapshot.recent_messages : [];
  const cached = state.roomMessages.get(roomId) || [];
  const combined = mergeById(cached, recent.filter((m) => messageBelongsToRoom(m, roomId)));
  return combined;
}

function latestMessageForRoom(roomId) {
  const list = messagesForRoom(roomId);
  return list.length ? list[list.length - 1] : null;
}

function unreadCountForRoom(roomId) {
  if (roomId === state.activeRoomId || roomId === 'history') return 0;
  const lastRead = Number(state.readIds[roomId] || 0);
  const msgs = messagesForRoom(roomId);
  let count = 0;
  for (const m of msgs) {
    if (Number(m.id) > lastRead && !isHumanSender(m.from_id)) count++;
  }
  return count;
}

function markRoomRead(roomId) {
  if (!roomId || roomId === 'history') return;
  const msgs = messagesForRoom(roomId);
  const maxId = msgs.length ? Number(msgs[msgs.length - 1].id || 0) : 0;
  const prev = Number(state.readIds[roomId] || 0);
  if (maxId > prev) {
    state.readIds[roomId] = maxId;
    saveJsonStorage(READ_STORAGE_KEY, state.readIds);
  }
}

async function ensureRoomLoaded(roomId, force = false) {
  if (!roomId || !state.snapshot) return;
  const meta = state.roomMeta.get(roomId);
  if (!force && meta && (meta.loaded || meta.loading)) return;
  const nextMeta = meta || { hasMore: false, oldestId: null, loading: false, loaded: false };
  nextMeta.loading = true;
  state.roomMeta.set(roomId, nextMeta);
  try {
    const res = await fetchRoomMessages(roomId, 60);
    const msgs = Array.isArray(res?.messages) ? res.messages : [];
    state.roomMessages.set(roomId, mergeById(state.roomMessages.get(roomId) || [], msgs));
    const oldest = res?.next_before_id != null
      ? Number(res.next_before_id)
      : (msgs.length ? Math.min(...msgs.map((m) => Number(m.id)).filter((n) => n > 0)) : null);
    state.roomMeta.set(roomId, {
      hasMore: Boolean(res?.has_more),
      oldestId: oldest && Number.isFinite(oldest) ? oldest : null,
      loading: false,
      loaded: true,
    });
    if (roomId === state.activeRoomId) {
      markRoomRead(roomId);
      renderMessages(true);
    }
    renderList();
  } catch {
    nextMeta.loading = false;
  }
}

async function loadOlderMessages(roomId) {
  const meta = state.roomMeta.get(roomId);
  if (!meta || !meta.hasMore || meta.loading || !meta.oldestId) return;
  meta.loading = true;
  renderMessages(false);
  try {
    const res = await fetchRoomMessages(roomId, 60, meta.oldestId);
    const older = Array.isArray(res?.messages) ? res.messages : [];
    state.roomMessages.set(roomId, mergeById(state.roomMessages.get(roomId) || [], older));
    meta.hasMore = Boolean(res?.has_more) && older.length > 0;
    meta.oldestId = res?.next_before_id ? Number(res.next_before_id) : meta.oldestId;
  } catch {}
  meta.loading = false;
  if (roomId === state.activeRoomId) renderMessages(false);
}

// ── Room Descriptors ─────────────────────────────────────────────────────────

function getRoomDescriptor(roomId) {
  const agents = agentPeers();
  if (roomId === 'all') {
    const activeTargets = agents.filter((a) => !a.muted);
    const online = activeTargets.filter((a) => a.status === 'online').length;
    return {
      id: 'all',
      kind: 'all',
      name: '전체 대화방',
      short: '전',
      color: '#E0A400',
      members: activeTargets.length,
      online,
      mutedCount: agents.length - activeTargets.length,
    };
  }
  if (roomId === 'history') {
    return {
      id: 'history',
      kind: 'history',
      name: '전체 대화기록',
      short: '기',
      color: '#64748B',
      members: agents.length,
      online: agents.filter((a) => a.status === 'online').length,
    };
  }
  if (roomId.startsWith('grp:')) {
    const g = serverGroups().find((r) => r.id === roomId);
    if (!g) return null;
    const memberPeers = (g.members || []).map((id) => peerById(id)).filter(Boolean);
    const online = memberPeers.filter((p) => p.status === 'online').length;
    return {
      id: g.id,
      kind: 'group',
      name: g.name || memberPeers.map(peerName).join(', ') || '그룹 대화방',
      short: String(memberPeers.length || '그'),
      color: '#178A8A',
      members: memberPeers.length,
      memberIds: g.members || [],
      memberPeers,
      online,
      raw: g,
    };
  }
  if (roomId.startsWith('direct:')) {
    const pid = roomId.slice(7);
    const p = peerById(pid);
    if (!p) return null;
    const name = peerName(p);
    return {
      id: roomId,
      kind: 'agent',
      peerId: p.id,
      peer: p,
      name,
      short: shortName(name),
      color: hashColor(p.id),
      server: serverNameOf(p),
      online: p.status === 'online',
      activity: p.activity || 'idle',
      activityDetail: p.activity_detail || '',
      queue: Number(p.undelivered_count || 0),
      muted: Boolean(p.muted),
    };
  }
  return null;
}

// ── Call Controller Wiring ───────────────────────────────────────────────────

const callCtrl = new CallController({
  getVoiceConfig: () => state.voiceConfig,
  getMePeer: () => mePeer(),
  getPeerById: (id) => peerById(id),
  getMaxMsgId: () => globalMaxMsgId(),
  getServerName: (p) => serverNameOf(p),
  getShortName: (n) => shortName(n),
  onStateChange: (ctrl) => {
    const app = $('app');
    if (app) app.dataset.call = ctrl.active ? 'on' : 'off';
    if (!ctrl.active && app) app.dataset.callmin = '0';
    renderHead();
    renderMessages(false);
  },
  onCallSessionEvent: (ev) => {
    if (ev.type === 'start') {
      const arr = state.callMarks.get(ev.roomId) || [];
      arr.push({ kind: 'start', ts: ev.startedAt, active: true });
      state.callMarks.set(ev.roomId, arr);
      renderMessages(true);
    } else if (ev.type === 'end') {
      const arr = state.callMarks.get(ev.roomId) || [];
      const last = [...arr].reverse().find((x) => x.kind === 'start' && x.active);
      if (last) {
        last.active = false;
        last.durationSec = ev.durationSec;
      }
      arr.push({ kind: 'end', ts: Date.now() });
      state.callMarks.set(ev.roomId, arr);
      renderMessages(false);
    } else if (ev.type === 'message_id' && ev.messageId) {
      state.voiceMsgIds.add(Number(ev.messageId));
      saveJsonStorage(VOICE_MSG_KEY, [...state.voiceMsgIds].slice(-300));
      renderMessages(false);
    }
  },
  onRefreshNeeded: () => {
    void refreshNow();
  },
});

// ── Renderers ────────────────────────────────────────────────────────────────

function renderAvatar(short, color, showDot, isOnline) {
  return `<span class="av" style="background:${color}">${escHtml(short)}${showDot ? `<i class="${isOnline ? '' : 'off'}"></i>` : ''}</span>`;
}

function renderStatusChip(peer) {
  if (!peer) return '';
  if (peer.muted) return '<span class="st muted">일시정지</span>';
  if (peer.activity === 'waiting') return '<span class="st wait">확인 필요</span>';
  if (peer.activity === 'working') {
    const clk = getWorkElapsed(peer.id);
    const sec = clk ? clk.sec : 0;
    const plus = clk && clk.isPlus ? '+' : '';
    const title = plus ? ' title="화면을 연 뒤부터 센 시간"' : '';
    return `<span class="st work" data-el="${escHtml(peer.id)}"${title}>작업 중 ${formatElapsedKo(sec)}${plus}</span>`;
  }
  const q = Number(peer.undelivered_count || 0);
  if (q > 0) return `<span class="st queue">큐 ${q}</span>`;
  return '';
}

function renderRoomRow(desc, showSrv) {
  const last = latestMessageForRoom(desc.id);
  const unread = unreadCountForRoom(desc.id);
  const isAgent = desc.kind === 'agent';
  const isOff = isAgent && !desc.online;

  let preview = '';
  if (isAgent) {
    if ((desc.activity === 'working' || desc.activity === 'waiting') && desc.activityDetail) {
      preview = desc.activityDetail;
    } else if (last) {
      preview = String(last.text || (last.attachments?.length ? `📎 ${last.attachments[0].name}` : ''));
    } else {
      preview = desc.online ? '온라인 · 1:1 대화 가능' : '오프라인 · 켜지면 전달';
    }
  } else if (desc.kind === 'all') {
    preview = `${desc.members}개 봇 동시 지시 · 온라인 ${desc.online}/${desc.members}`;
  } else if (desc.kind === 'history') {
    preview = last ? `${peerName(peerById(last.from_id)) || last.from_alias || ''}: ${last.text}` : '모든 대화 타임라인';
  } else {
    preview = last ? `${peerName(peerById(last.from_id)) || last.from_alias || ''}: ${last.text}` : `참여 봇 ${desc.members}명 · 온라인 ${desc.online}`;
  }

  const time = last ? formatClock(last.sent_at) : '';
  const chip = isAgent ? renderStatusChip(desc.peer) : '';
  const srvTag = showSrv && isAgent && desc.server ? `<span class="srv">${escHtml(desc.server)}</span>` : '';

  return `<button type="button" class="room ${isOff ? 'is-off' : ''}" data-room-id="${escHtml(desc.id)}" ${desc.id === state.activeRoomId ? 'aria-current="true"' : ''}>
    ${renderAvatar(desc.short, desc.color, isAgent, desc.online)}
    <span class="r-body">
      <span class="r-top">
        <span class="r-name">${escHtml(desc.name)}</span>
        ${srvTag}
        <span class="r-time">${escHtml(time)}</span>
      </span>
      <span class="r-sub">
        ${chip}
        <span class="r-last">${escHtml(preview)}</span>
        ${unread > 0 ? `<span class="badge" aria-label="안 읽은 메시지 ${unread}개">${unread}</span>` : ''}
      </span>
    </span>
  </button>`;
}

function renderList() {
  const agents = agentPeers();
  const groups = serverGroups();
  const allDescs = [
    getRoomDescriptor('all'),
    getRoomDescriptor('history'),
    ...groups.map((g) => getRoomDescriptor(g.id)).filter(Boolean),
  ];
  const agentDescs = agents.map((p) => getRoomDescriptor('direct:' + p.id)).filter(Boolean);

  const turnList = [...allDescs, ...agentDescs].filter(
    (d) => unreadCountForRoom(d.id) > 0 || (d.kind === 'agent' && d.activity === 'waiting'),
  );
  const busyList = agentDescs.filter((d) => d.activity === 'working');

  $('filters').innerHTML = [
    ['all', '전체', ''],
    ['turn', '내 차례', turnList.length],
    ['busy', '작업 중', busyList.length],
  ]
    .map(
      ([k, lbl, n]) =>
        `<button type="button" class="chip-btn" data-filter="${k}" aria-pressed="${state.filter === k}">${lbl}${n !== '' ? ` <b>${n}</b>` : ''}</button>`,
    )
    .join('');

  const q = state.searchQuery.trim().toLowerCase();
  const matchesSearch = (desc) => {
    if (!q) return true;
    const last = latestMessageForRoom(desc.id);
    const hay = [desc.name, desc.server || '', desc.activityDetail || '', last?.text || ''].join(' ').toLowerCase();
    return hay.includes(q);
  };

  let html = '';
  if (q) {
    const matched = [...allDescs, ...agentDescs].filter(matchesSearch);
    html = matched.length
      ? `<div class="sec"><span class="s-lbl">검색 결과 (${matched.length})</span></div>` +
        matched.map((d) => renderRoomRow(d, true)).join('')
      : `<div class="empty-list">'${escHtml(state.searchQuery)}'와 일치하는 방이나 봇이 없습니다.</div>`;
  } else if (state.filter === 'turn') {
    html = turnList.length
      ? `<div class="sec"><span class="s-lbl">내가 답하거나 확인할 대화</span></div>` +
        turnList.map((d) => renderRoomRow(d, true)).join('')
      : `<div class="empty-list">지금 확인이 필요한 대화가 없습니다.</div>`;
  } else if (state.filter === 'busy') {
    html = busyList.length
      ? `<div class="sec"><span class="s-lbl">지금 일하는 봇</span></div>` +
        busyList.map((d) => renderRoomRow(d, true)).join('')
      : `<div class="empty-list">현재 작업 중인 봇이 없습니다.</div>`;
  } else {
    html += `<div class="sec"><span class="s-lbl">방</span></div>` + allDescs.map((d) => renderRoomRow(d, false)).join('');

    const hosts = hostPeers();
    const hostIdSet = new Set(hosts.map((h) => h.id));

    for (const host of hosts) {
      const children = agentDescs.filter((d) => d.peer.host_id === host.id);
      const isHostOn = host.status === 'online';
      const meta = isHostOn ? `연결됨 · 봇 ${children.length}` : '연결 끊김 · 메시지는 큐에 보관';
      html += `<div class="sec" data-host-id="${escHtml(host.id)}"><span class="dot ${isHostOn ? '' : 'off'}"></span><span class="s-lbl">${escHtml(peerName(host))}</span><span class="meta">${escHtml(meta)}</span></div>`;
      html += children.length
        ? children.map((d) => renderRoomRow(d, false)).join('')
        : `<div class="empty-list" style="padding:8px 12px">등록된 에이전트 없음</div>`;
    }

    const orphans = agentDescs.filter((d) => !d.peer.host_id || !hostIdSet.has(d.peer.host_id));
    if (orphans.length) {
      const anyOn = orphans.some((d) => d.online);
      html += `<div class="sec"><span class="dot ${anyOn ? '' : 'off'}"></span><span class="s-lbl">기타</span><span class="meta">봇 ${orphans.length}</span></div>`;
      html += orphans.map((d) => renderRoomRow(d, false)).join('');
    }
  }

  $('list').innerHTML = html;
}

function renderHead() {
  const desc = getRoomDescriptor(state.activeRoomId) || getRoomDescriptor('all');
  if (!desc) return;
  const isAgent = desc.kind === 'agent';
  const liveThis = callCtrl.active && isAgent && callCtrl.peerId === desc.peerId;

  let subHtml = '';
  if (isAgent) {
    subHtml = `<span class="srv">${escHtml(desc.server)}</span><span class="conn ${desc.online ? '' : 'off'}">${desc.online ? '온라인' : '오프라인'}</span>${renderStatusChip(desc.peer)}`;
  } else if (desc.kind === 'all') {
    subHtml = `모든 봇에게 동시 지시 · 온라인 ${desc.online}/${desc.members}`;
  } else if (desc.kind === 'history') {
    subHtml = `모든 대화방 메시지 모아보기`;
  } else {
    const names = desc.memberPeers.map((p) => `${peerName(p)}(${serverNameOf(p)})`).join(', ');
    subHtml = `참여 ${desc.members}명 · 온라인 ${desc.online}${names ? ` · ${escHtml(names)}` : ''}`;
  }

  // D10: Header has ONLY Call button (on 1:1 agent) and ⋯ menu button!
  const callBtnHtml = isAgent
    ? `<button type="button" class="btn ${liveThis ? 'live' : 'primary'}" id="callbtn" aria-label="${liveThis ? '통화 중, 통화 화면 열기' : escHtml(desc.name) + '에게 음성 통화'}" ${!desc.online && !liveThis ? 'disabled title="오프라인이라 통화할 수 없습니다"' : ''}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/></svg>
        <span class="lbl">${liveThis ? '통화 중 ' + formatMmSs(callCtrl.getElapsedSec()) : '통화'}</span>
      </button>`
    : '';

  $('head').innerHTML = `
    <button type="button" class="icon-btn back" id="backBtn" aria-label="대화방 목록으로">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>
    </button>
    ${renderAvatar(desc.short, desc.color, isAgent, desc.online)}
    <div class="c-title">
      <h2>${escHtml(desc.name)}</h2>
      <p>${subHtml}</p>
    </div>
    ${callBtnHtml}
    <button type="button" class="icon-btn" id="moreBtn" aria-label="더 보기: 자동 읽기, 그룹 초대, 일시정지, 대시보드 설정" aria-haspopup="menu">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>
    </button>
  `;

  renderComposerTarget(desc);
}

function renderComposerTarget(desc) {
  const isHistory = desc.kind === 'history';
  const composer = $('composer');
  if (composer) composer.hidden = isHistory;
  if (isHistory) return;

  const toEl = $('to');
  const sendBtn = $('send');
  const now = Date.now();
  const isConfirming = desc.kind === 'all' && state.broadcastConfirmUntil > now;

  if (desc.kind === 'all') {
    const off = Math.max(0, desc.members - desc.online);
    toEl.innerHTML = `받는 대상 <b>봇 ${desc.members}개</b> · 온라인 ${desc.online} · 오프라인 ${off}(켜지면 전달)${desc.mutedCount ? ` · 일시정지 ${desc.mutedCount}개 제외` : ''}`;
    sendBtn.textContent = isConfirming ? '한 번 더 누르면 전송' : `${desc.members}개 봇에게 전송`;
    sendBtn.className = isConfirming ? 'send confirm' : 'send';
  } else if (desc.kind === 'group') {
    toEl.innerHTML = `받는 대상 <b>${escHtml(desc.name)}</b> · @로 특정 봇 지정 가능`;
    sendBtn.textContent = '전송';
    sendBtn.className = 'send';
  } else {
    toEl.innerHTML = `받는 대상 <b>${escHtml(desc.name)}</b> <span class="srv">${escHtml(desc.server)}</span>${!desc.online ? ' · 오프라인이라 켜지면 전달됩니다' : ''}${desc.muted ? ' · 일시정지 상태(전송 불가)' : ''}`;
    sendBtn.textContent = '전송';
    sendBtn.className = 'send';
  }

  sendBtn.disabled = !state.hubConnected || (desc.kind === 'agent' && desc.muted) || (desc.kind === 'all' && desc.members === 0);
}

// Group fanned-out broadcast/group messages from human into a single display bubble
function groupDisplayItems(msgs, roomId) {
  const isMulti = roomId === 'all' || roomId.startsWith('grp:');
  const items = [];
  for (const m of msgs) {
    const isMe = isHumanSender(m.from_id);
    if (isMulti && isMe && items.length > 0) {
      const prev = items[items.length - 1];
      if (
        prev.type === 'msg' &&
        prev.isMe &&
        prev.text === m.text &&
        prev.from_id === m.from_id &&
        Math.abs(Date.parse(m.sent_at) - Date.parse(prev.sent_at)) <= 3000
      ) {
        prev.copies.push(m);
        continue;
      }
    }
    items.push({
      type: 'msg',
      id: m.id,
      isMe,
      from_id: m.from_id,
      from_alias: m.from_alias,
      to_id: m.to_id,
      to_alias: m.to_alias,
      text: m.text,
      sent_at: m.sent_at,
      delivered: Number(m.delivered) === 1,
      attachments: Array.isArray(m.attachments) ? m.attachments : [],
      reply_to_id: m.reply_to_id,
      reply_to_alias: m.reply_to_alias,
      reply_to_text: m.reply_to_text,
      copies: [m],
    });
  }
  return items;
}

function renderAttachmentsHtml(atts) {
  if (!atts || !atts.length) return '';
  return `<div class="file-list">${atts
    .map((a) => {
      const mime = String(a.mime || '');
      const name = String(a.name || a.id);
      const canPreview =
        /^image\/|^text\/|application\/pdf|application\/json|application\/xml|javascript/i.test(mime) ||
        /\.(html?|md|txt|json|csv|xml|svg|png|jpe?g|gif|webp|pdf)$/i.test(name);
      return `<div class="file">
        <span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M7 3h7l5 5v13H7zM14 3v5h5"/></svg></span>
        <span class="f-info"><b>${escHtml(name)}</b><small>${formatBytes(a.size)}</small></span>
        <span class="f-acts">
          ${canPreview ? `<button type="button" class="btn sm" data-preview-id="${escHtml(a.id)}" data-preview-name="${escHtml(name)}" data-preview-mime="${escHtml(mime)}">바로 보기</button>` : ''}
          <button type="button" class="btn sm" data-download-id="${escHtml(a.id)}" data-download-name="${escHtml(name)}">저장</button>
        </span>
      </div>`;
    })
    .join('')}</div>`;
}

function renderMessages(scrollToBottom = false) {
  const roomId = state.activeRoomId;
  const desc = getRoomDescriptor(roomId) || getRoomDescriptor('all');
  if (!desc) return;

  const timeline = $('timeline');
  const wasNearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90;

  const rawMsgs = messagesForRoom(roomId);
  const items = groupDisplayItems(rawMsgs, roomId);
  const optItems = state.optimistic.filter((o) => o.roomId === roomId);
  const marks = state.callMarks.get(roomId) || [];
  const meta = state.roomMeta.get(roomId);

  const parts = [];
  if (meta && meta.hasMore) {
    parts.push(
      `<button type="button" class="btn sm load-more" id="loadMoreBtn" ${meta.loading ? 'disabled' : ''}>${meta.loading ? '불러오는 중…' : '이전 대화 더 보기'}</button>`,
    );
  }

  if (!items.length && !optItems.length && !marks.length) {
    parts.push(`<div class="empty-chat"><h3>${escHtml(desc.name)}</h3><p>${desc.kind === 'history' ? '아직 대화 기록이 없습니다.' : '메시지를 보내 대화를 시작해 보세요.'}</p></div>`);
  }

  // Merge call marks chronologically with messages
  const combined = [
    ...items.map((it) => ({ kind: 'item', ts: Date.parse(it.sent_at) || 0, data: it })),
    ...marks.map((mk) => ({ kind: 'mark', ts: mk.ts || 0, data: mk })),
  ].sort((a, b) => a.ts - b.ts);

  let lastDay = '';
  const showServerOnBubble = desc.kind !== 'agent';

  for (let idx = 0; idx < combined.length; idx++) {
    const entry = combined[idx];
    if (entry.kind === 'mark') {
      const mk = entry.data;
      if (mk.kind === 'start') {
        const lbl = mk.active
          ? `📞 통화 중 · ${formatClock(new Date(mk.ts).toISOString())} 시작`
          : `📞 통화 ${formatElapsedKo(mk.durationSec || 0)} · ${formatClock(new Date(mk.ts).toISOString())}`;
        parts.push(`<div class="callmark">${escHtml(lbl)}</div>`);
      } else {
        parts.push(`<div class="callmark">통화 종료</div>`);
      }
      continue;
    }

    const m = entry.data;
    const dayKey = formatDayKey(m.sent_at);
    if (dayKey && dayKey !== lastDay) {
      lastDay = dayKey;
      parts.push(`<div class="day">${escHtml(formatDayLabel(m.sent_at))}</div>`);
    }

    const isVoice = m.copies.some((c) => state.voiceMsgIds.has(Number(c.id)));
    const isLong = countVisualLines(m.text) > 15;
    const isExpanded = state.expandedMsgIds.has(m.id);
    const mdHtml = renderMarkdown(m.text);
    const replyQuoteHtml = m.reply_to_id
      ? `<div class="reply-quote">↩ ${escHtml(m.reply_to_alias || '메시지')}: ${escHtml(m.reply_to_text || '')}</div>`
      : '';

    const timeStr = formatClock(m.sent_at);

    if (m.isMe) {
      let statusHtml = '';
      if (m.copies.length > 1) {
        // Count replies received after this broadcast from distinct target bots
        const targetIds = new Set(m.copies.map((c) => c.to_id));
        const maxCopyId = Math.max(...m.copies.map((c) => Number(c.id || 0)));
        const repliedBots = new Set();
        for (const later of rawMsgs) {
          if (Number(later.id) > maxCopyId && targetIds.has(later.from_id)) {
            repliedBots.add(later.from_id);
          }
        }
        const queued = m.copies.filter((c) => Number(c.delivered) === 0);
        const deliveredCount = m.copies.length - queued.length;
        const summaryParts = [];
        if (repliedBots.size > 0) summaryParts.push(`${repliedBots.size}/${m.copies.length} 답장`);
        else if (deliveredCount > 0) summaryParts.push(`${deliveredCount}/${m.copies.length} 전달됨`);
        if (queued.length > 0) summaryParts.push(`${queued.length}개 큐 대기`);
        statusHtml = `<span>${escHtml(summaryParts.join(' · ') || '허브 접수')}</span>`;
        if (queued.length > 0) {
          const ids = queued.map((c) => c.id).join(',');
          statusHtml += `<button type="button" class="danger-link" data-cancel-ids="${escHtml(ids)}">큐 취소</button>`;
        }
      } else {
        const target = peerById(m.to_id);
        const targetOnline = target ? target.status === 'online' : false;
        if (m.delivered) {
          statusHtml = `<span>전달됨</span>`;
        } else if (!targetOnline) {
          statusHtml = `<span>큐 대기 · 봇이 켜지면 전달</span><button type="button" class="danger-link" data-cancel-id="${escHtml(m.id)}">취소</button>`;
        } else {
          statusHtml = `<span>허브 접수</span><button type="button" class="danger-link" data-cancel-id="${escHtml(m.id)}">취소</button>`;
        }
      }

      const toHint = desc.kind === 'history' && m.to_alias ? `<span class="m-to">→ ${escHtml(m.to_alias)}</span>` : '';

      parts.push(`<div class="msg me" data-msg-id="${escHtml(m.id)}">
        <div class="m-col">
          <div class="bubble">
            ${replyQuoteHtml}
            <div class="md ${isLong && !isExpanded ? 'clamp' : ''}">${mdHtml}</div>
            ${isLong ? `<button type="button" class="more-btn" data-expand-id="${escHtml(m.id)}">${isExpanded ? '접기' : '전체 보기'}</button>` : ''}
            ${renderAttachmentsHtml(m.attachments)}
          </div>
          <div class="m-meta">
            ${isVoice ? '<span class="voice-tag">통화</span>' : ''}
            ${toHint}
            <span>${escHtml(timeStr)}</span>
            ${statusHtml}
          </div>
        </div>
      </div>`);
    } else {
      const sender = peerById(m.from_id);
      const sName = sender ? peerName(sender) : String(m.from_alias || m.from_id || '봇');
      const sServer = sender ? serverNameOf(sender) : '';
      const sColor = hashColor(m.from_id || sName);
      const sShort = shortName(sName);
      const isPlayingTts = state.msgTtsKey === String(m.id);

      parts.push(`<div class="msg" data-msg-id="${escHtml(m.id)}">
        ${renderAvatar(sShort, sColor, false, true)}
        <div class="m-col">
          <div class="m-name">
            <span>${escHtml(sName)}</span>
            ${showServerOnBubble && sServer ? `<span class="srv">${escHtml(sServer)}</span>` : ''}
            ${isVoice ? '<span class="voice-tag">통화</span>' : ''}
          </div>
          <div class="bubble">
            ${replyQuoteHtml}
            <div class="md ${isLong && !isExpanded ? 'clamp' : ''}">${mdHtml}</div>
            ${isLong ? `<button type="button" class="more-btn" data-expand-id="${escHtml(m.id)}">${isExpanded ? '접기' : '전체 보기'}</button>` : ''}
            ${renderAttachmentsHtml(m.attachments)}
          </div>
          <div class="m-meta">
            <span>${escHtml(timeStr)}</span>
            <button type="button" data-listen-id="${escHtml(m.id)}" aria-label="${isPlayingTts ? '읽기 멈추기' : '소리로 듣기'}">${isPlayingTts ? '멈춤' : '듣기'}</button>
            <button type="button" data-reply-id="${escHtml(m.id)}" aria-label="이 메시지에 답장">답장</button>
          </div>
        </div>
      </div>`);
    }
  }

  // Optimistic / failed messages (D5)
  for (const o of optItems) {
    parts.push(`<div class="msg me" data-client-id="${escHtml(o.clientId)}">
      <div class="m-col">
        <div class="bubble">
          <div class="md">${renderMarkdown(o.text)}</div>
          ${renderAttachmentsHtml(o.attachments)}
        </div>
        <div class="m-meta">
          <span>${escHtml(formatClock(o.sentAt))}</span>
          ${
            o.status === 'failed'
              ? `<span class="fail">전송 실패</span><button type="button" data-retry-client="${escHtml(o.clientId)}">다시 보내기</button><button type="button" class="danger-link" data-drop-client="${escHtml(o.clientId)}">삭제</button>`
              : `<span>전송 중…</span>`
          }
        </div>
      </div>
    </div>`);
  }

  // Bottom working / waiting cards for 1:1 agent room (D3, D5, D6)
  if (desc.kind === 'agent') {
    if (desc.activity === 'working') {
      const clk = getWorkElapsed(desc.peerId);
      const sec = clk ? clk.sec : 0;
      const plus = clk && clk.isPlus ? '+' : '';
      const detail = desc.activityDetail || '응답을 준비하는 중';
      parts.push(`<div class="working" role="status">
        <span class="st work" style="background:none;padding:0">작업 중</span>
        <b data-el="${escHtml(desc.peerId)}">${formatElapsedKo(sec)}${plus}</b>
        <span>${escHtml(detail)}${plus ? ' · 화면을 연 뒤부터 센 시간' : ''}</span>
        <button type="button" class="btn sm" data-interrupt-peer="${escHtml(desc.peerId)}">중단</button>
      </div>`);
    } else if (desc.activity === 'waiting') {
      // D6: No approve/reject buttons — inform only!
      const detail = desc.activityDetail || '확인이 필요합니다';
      const isAuthErr = /인증|401|403|token|key|api\s*key|auth|unauthorized|거부/i.test(detail);
      parts.push(`<div class="approval" role="status">
        <p><b>확인 필요</b> · ${escHtml(detail)}</p>
        <p>${
          isAuthErr
            ? `이 봇의 연결 정보가 거부됐습니다. <a href="/dashboard" target="_blank" rel="noopener noreferrer">대시보드의 봇 설정</a>에서 키를 다시 넣어야 합니다.`
            : `이 봇은 답을 받을 때까지 멈춰 있습니다. <b>${escHtml(desc.server)}</b>의 OpenBot 화면에서 승인하거나 답해야 합니다.`
        }</p>
      </div>`);
    }
  }

  $('msgs').innerHTML = parts.join('');
  if (scrollToBottom || wasNearBottom) {
    timeline.scrollTop = timeline.scrollHeight;
  }
}

function renderReplyAndAttachments() {
  const rb = $('replyBar');
  if (state.replyTo) {
    rb.hidden = false;
    $('replyBarText').textContent = `↩ ${state.replyTo.senderName}에게 답장: ${state.replyTo.text.slice(0, 70)}`;
  } else {
    rb.hidden = true;
  }

  const aq = $('attachQueue');
  if (state.pendingAttachments.length) {
    aq.hidden = false;
    aq.innerHTML = state.pendingAttachments
      .map(
        (a, i) =>
          `<span class="att-chip">📎 ${escHtml(a.name)} (${formatBytes(a.size)}) <button type="button" data-remove-att="${i}" aria-label="${escHtml(a.name)} 첨부 제거">✕</button></span>`,
      )
      .join('');
  } else {
    aq.hidden = true;
    aq.innerHTML = '';
  }
}

function updateHubConnectionUi(connected, statusLabel) {
  state.hubConnected = connected;
  const pill = $('hubStatusPill');
  const txt = $('hubStatusText');
  if (pill) {
    pill.classList.toggle('on', connected);
    pill.classList.toggle('err', !connected && Boolean(state.snapshot || state.authRequired));
  }
  if (txt) txt.textContent = statusLabel || (connected ? '허브 연결됨' : '연결 끊김 · 재연결 중…');

  const banner = $('hubdown');
  if (banner) {
    banner.hidden = connected || state.authRequired || !state.seenInitialSnapshot;
  }
  const desc = getRoomDescriptor(state.activeRoomId);
  if (desc) renderComposerTarget(desc);
}

// ── Actions ──────────────────────────────────────────────────────────────────

function openRoom(roomId, pushMobileChat = true) {
  if (!roomId) return;
  const desc = getRoomDescriptor(roomId);
  if (!desc) return;
  state.activeRoomId = roomId;
  state.broadcastConfirmUntil = 0;
  clearTimeout(state.broadcastTimer);
  closeMentionMenu();
  markRoomRead(roomId);
  if (pushMobileChat) $('app').dataset.view = 'chat';
  renderList();
  renderHead();
  renderMessages(true);
  void ensureRoomLoaded(roomId);
}

async function sendCurrentMessage(retryClientId = null) {
  if (!state.hubConnected) {
    showToast('허브 연결이 끊겨 전송할 수 없습니다.');
    return;
  }

  let opt = null;
  if (retryClientId) {
    opt = state.optimistic.find((o) => o.clientId === retryClientId);
    if (!opt) return;
    opt.status = 'sending';
    renderMessages(false);
  } else {
    const desc = getRoomDescriptor(state.activeRoomId);
    if (!desc || desc.kind === 'history') return;

    const ta = $('ta');
    const text = ta.value.trim();
    const atts = [...state.pendingAttachments];
    if (!text && !atts.length) return;

    // D7: Broadcast requires double confirmation!
    if (desc.kind === 'all') {
      const now = Date.now();
      if (state.broadcastConfirmUntil <= now) {
        state.broadcastConfirmUntil = now + 3000;
        renderComposerTarget(desc);
        clearTimeout(state.broadcastTimer);
        state.broadcastTimer = setTimeout(() => {
          state.broadcastConfirmUntil = 0;
          const d = getRoomDescriptor(state.activeRoomId);
          if (d) renderComposerTarget(d);
        }, 3050);
        return;
      }
      state.broadcastConfirmUntil = 0;
      clearTimeout(state.broadcastTimer);
    }

    const me = mePeer();
    let toId = null;
    let toIds = null;
    if (desc.kind === 'agent') {
      toId = desc.peerId;
    } else if (desc.kind === 'all') {
      toIds = agentPeers().filter((p) => !p.muted).map((p) => p.id);
    } else if (desc.kind === 'group') {
      const mentioned = extractMentionedPeerIds(text, desc.memberPeers);
      toIds = (mentioned.length ? mentioned : desc.memberPeers.map((p) => p.id)).filter((id) => !peerById(id)?.muted);
    }

    if (!toId && (!toIds || !toIds.length)) {
      showToast('전송할 수 있는 활성 봇이 없습니다.');
      return;
    }

    opt = {
      clientId: 'c_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      roomId: desc.id,
      text: text || (atts.length ? `[첨부 ${atts.length}개]` : ''),
      toId,
      toIds,
      fromId: me ? me.id : undefined,
      attachments: atts,
      replyToId: state.replyTo ? state.replyTo.id : null,
      sentAt: new Date().toISOString(),
      status: 'sending',
    };
    state.optimistic.push(opt);
    ta.value = '';
    autoSizeTextarea();
    state.pendingAttachments = [];
    state.replyTo = null;
    renderReplyAndAttachments();
    renderComposerTarget(desc);
    renderMessages(true);
  }

  const body = {
    text: opt.text,
    room_id: opt.roomId,
  };
  if (opt.fromId) body.from_id = opt.fromId;
  if (opt.toIds) body.to_ids = opt.toIds;
  else body.to_id = opt.toId;
  if (opt.replyToId) body.reply_to_id = opt.replyToId;
  if (opt.attachments && opt.attachments.length) {
    body.attachments = opt.attachments.map((a) => a.id);
  }

  try {
    await postMessage(body);
    state.optimistic = state.optimistic.filter((o) => o.clientId !== opt.clientId);
    await refreshNow();
    renderMessages(true);
  } catch (err) {
    opt.status = 'failed';
    opt.error = err.message || '전송 실패';
    renderMessages(false);
    showToast(`전송 실패: ${opt.error}`);
  }
}

function extractMentionedPeerIds(text, candidates) {
  const found = new Set();
  // First check disambiguated @name(server) mentions
  for (const p of candidates) {
    const name = peerName(p);
    const srv = serverNameOf(p);
    if (name && srv && text.includes(`@${name}(${srv})`)) {
      found.add(p.id);
    }
  }
  if (found.size > 0) return [...found];
  // Then check @name or @alias mentions
  for (const p of candidates) {
    const name = peerName(p);
    if ((name && text.includes('@' + name)) || (p.alias && text.includes('@' + p.alias))) {
      found.add(p.id);
    }
  }
  return [...found];
}

async function handleCancelQueued(ids) {
  let okCount = 0;
  for (const id of ids) {
    try {
      await cancelQueuedMessage(id);
      // Remove from local caches immediately
      for (const [k, list] of state.roomMessages.entries()) {
        state.roomMessages.set(k, list.filter((m) => Number(m.id) !== Number(id)));
      }
      if (state.snapshot?.recent_messages) {
        state.snapshot.recent_messages = state.snapshot.recent_messages.filter((m) => Number(m.id) !== Number(id));
      }
      okCount++;
    } catch (err) {
      showToast(err.message || '큐 취소에 실패했습니다.');
    }
  }
  if (okCount > 0) {
    showToast('대기 중이던 메시지를 취소했습니다.');
    await refreshNow();
  }
}

async function handleInterrupt(peerId) {
  try {
    await interruptPeer(peerId, state.activeRoomId);
    showToast('작업 중단 요청을 보냈습니다.');
    await refreshNow();
  } catch (err) {
    showToast(`중단 요청 실패: ${err.message}`);
  }
}

async function handleUploadFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const me = mePeer();
  for (const f of files) {
    try {
      const ref = await uploadAttachment(f, me ? me.id : '');
      state.pendingAttachments.push(ref);
      renderReplyAndAttachments();
    } catch (err) {
      showToast(`첨부 실패 (${f.name}): ${err.message}`);
    }
  }
}

// ── Attachment Preview (Sandboxed HTML without allow-same-origin!) ───────────

async function openAttachmentPreview(id, name, mime) {
  const dlg = $('previewDialog');
  const title = $('previewTitle');
  const img = $('previewImg');
  const frame = $('previewFrame');
  const pre = $('previewText');
  const copyBtn = $('previewCopyBtn');
  const dlBtn = $('previewDownloadBtn');

  title.textContent = name;
  img.hidden = true;
  frame.hidden = true;
  frame.removeAttribute('srcdoc');
  frame.removeAttribute('src');
  pre.hidden = true;
  copyBtn.hidden = true;

  if (openAttachmentPreview._blobUrl) {
    URL.revokeObjectURL(openAttachmentPreview._blobUrl);
    openAttachmentPreview._blobUrl = '';
  }

  try {
    const isHtml = /text\/html/i.test(mime) || /\.html?$/i.test(name);
    const isImg = /^image\//i.test(mime) || /\.(png|jpe?g|gif|webp|svg)$/i.test(name);
    const isPdf = /application\/pdf/i.test(mime) || /\.pdf$/i.test(name);

    const resp = await fetchAttachmentResponse(id, isImg || isPdf);
    const blob = await resp.blob();
    const blobUrl = URL.createObjectURL(blob);
    openAttachmentPreview._blobUrl = blobUrl;
    dlBtn.href = blobUrl;
    dlBtn.download = name;

    if (isHtml) {
      // Strictly sandboxed iframe (sandbox="allow-scripts allow-forms", NO allow-same-origin)
      const htmlText = await blob.text();
      frame.setAttribute('sandbox', 'allow-scripts allow-forms');
      frame.srcdoc = htmlText;
      frame.hidden = false;
    } else if (isImg) {
      img.src = blobUrl;
      img.alt = name;
      img.hidden = false;
    } else if (isPdf) {
      frame.setAttribute('sandbox', 'allow-scripts allow-forms');
      frame.src = blobUrl;
      frame.hidden = false;
    } else {
      const txt = await blob.text();
      pre.textContent = txt;
      pre.hidden = false;
      copyBtn.hidden = false;
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(txt);
          showToast('내용을 복사했습니다.');
        } catch {}
      };
    }
    dlg.showModal();
  } catch (err) {
    showToast(err.message || '미리보기를 열 수 없습니다.');
  }
}

async function downloadAttachment(id, name) {
  try {
    const resp = await fetchAttachmentResponse(id, false);
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    showToast(err.message || '다운로드 실패');
  }
}

// ── Inline Message Listen (TTS) ──────────────────────────────────────────────

function stopMessageTts() {
  if (state.msgAudio) {
    try { state.msgAudio.pause(); state.msgAudio.src = ''; } catch {}
    state.msgAudio = null;
  }
  if (state.msgAudioUrl) {
    try { URL.revokeObjectURL(state.msgAudioUrl); } catch {}
    state.msgAudioUrl = '';
  }
  if ('speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch {}
  }
  state.msgTtsKey = '';
  renderMessages(false);
}

async function toggleMessageListen(msg) {
  const key = String(msg.id);
  if (state.msgTtsKey === key) {
    stopMessageTts();
    return;
  }
  stopMessageTts();
  const clean = cleanTextForSpeech(msg.text);
  if (!clean) return;
  state.msgTtsKey = key;
  renderMessages(false);

  const cfg = state.voiceConfig || {};
  const peer = peerById(msg.from_id);
  if (cfg.tts_enabled || cfg.tts_provider) {
    try {
      const blob = await fetchTtsAudioBlob(clean, {
        peerId: peer ? peer.id : '',
        voice: peer ? (peer.effective_voice_id || peer.voice_id || '') : '',
        language: cfg.language || 'ko',
      });
      if (state.msgTtsKey !== key) return;
      const url = URL.createObjectURL(blob);
      state.msgAudioUrl = url;
      const audio = new Audio(url);
      state.msgAudio = audio;
      audio.onended = () => { if (state.msgTtsKey === key) stopMessageTts(); };
      audio.onerror = () => { if (state.msgTtsKey === key) stopMessageTts(); };
      await audio.play();
      return;
    } catch {}
  }

  if ('speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined') {
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = cfg.language === 'en' ? 'en-US' : 'ko-KR';
    u.onend = () => { if (state.msgTtsKey === key) stopMessageTts(); };
    u.onerror = () => { if (state.msgTtsKey === key) stopMessageTts(); };
    window.speechSynthesis.speak(u);
  } else {
    stopMessageTts();
    showToast('이 브라우저에서 음성 읽기를 지원하지 않습니다.');
  }
}

// ── Composer Dictation ───────────────────────────────────────────────────────

async function toggleComposerDictation() {
  const btn = $('dictateBtn');
  if (state.dictating) {
    state.dictating = false;
    btn.setAttribute('aria-pressed', 'false');
    if (state.dictRec) {
      try { state.dictRec.stop(); } catch {}
      state.dictRec = null;
    }
    if (state.dictMediaRec) {
      const rec = state.dictMediaRec;
      state.dictMediaRec = null;
      const stream = state.dictStream;
      state.dictStream = null;
      const blob = await new Promise((resolve) => {
        rec.onstop = () => resolve(new Blob(state.dictChunks, { type: rec.mimeType || 'audio/webm' }));
        if (rec.state !== 'inactive') rec.stop();
        else resolve(null);
      });
      try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
      state.dictChunks = [];
      if (blob && blob.size > 64) {
        try {
          const text = await transcribeAudioBlob(blob, state.voiceConfig?.language || 'ko');
          if (text) appendToComposer(text);
        } catch (err) {
          showToast(`음성 입력 실패: ${err.message}`);
        }
      }
    }
    return;
  }

  const useCloud = Boolean(state.voiceConfig?.direct_stt_enabled && navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined');
  if (useCloud) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.dictStream = stream;
      state.dictChunks = [];
      const rec = new MediaRecorder(stream);
      state.dictMediaRec = rec;
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) state.dictChunks.push(e.data); };
      rec.start(250);
      state.dictating = true;
      btn.setAttribute('aria-pressed', 'true');
      showToast('음성 녹음 중… 다시 누르면 글로 입력됩니다.');
    } catch {
      showToast('마이크 권한을 허용해 주세요.');
    }
    return;
  }

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    showToast('이 브라우저는 음성 입력을 지원하지 않습니다.');
    return;
  }
  const rec = new SR();
  rec.lang = state.voiceConfig?.language === 'en' ? 'en-US' : 'ko-KR';
  rec.interimResults = false;
  rec.onresult = (e) => {
    const t = Array.from(e.results).map((r) => r[0]?.transcript || '').join(' ').trim();
    if (t) appendToComposer(t);
  };
  rec.onend = () => {
    state.dictating = false;
    state.dictRec = null;
    btn.setAttribute('aria-pressed', 'false');
  };
  rec.onerror = () => {
    state.dictating = false;
    state.dictRec = null;
    btn.setAttribute('aria-pressed', 'false');
  };
  state.dictRec = rec;
  state.dictating = true;
  btn.setAttribute('aria-pressed', 'true');
  rec.start();
}

function appendToComposer(text) {
  const ta = $('ta');
  ta.value = (ta.value.trim() ? ta.value.trim() + ' ' : '') + text;
  autoSizeTextarea();
  ta.focus();
}

// ── @Mention Autocomplete ────────────────────────────────────────────────────

function updateMentionMenu() {
  const desc = getRoomDescriptor(state.activeRoomId);
  if (!desc || (desc.kind !== 'group' && desc.kind !== 'all')) return closeMentionMenu();
  const ta = $('ta');
  const before = ta.value.slice(0, ta.selectionStart);
  const m = before.match(/(^|\s)@([^\s@]*)$/);
  if (!m) return closeMentionMenu();
  const q = m[2].toLowerCase();
  const pool = desc.kind === 'group' ? desc.memberPeers : agentPeers();
  const matches = pool.filter((p) => peerName(p).toLowerCase().includes(q));
  if (!matches.length) return closeMentionMenu();

  state.mentionMatches = matches;
  state.mentionIndex = Math.min(state.mentionIndex, matches.length - 1);
  const menu = $('mentionMenu');
  menu.hidden = false;
  menu.innerHTML = matches
    .map(
      (p, i) =>
        `<button type="button" class="mention-item" role="option" data-mention-idx="${i}" aria-selected="${i === state.mentionIndex}"><b>@${escHtml(peerName(p))}</b> <span class="srv">${escHtml(serverNameOf(p))}</span></button>`,
    )
    .join('');
}

function closeMentionMenu() {
  state.mentionMatches = [];
  state.mentionIndex = 0;
  const menu = $('mentionMenu');
  if (menu) menu.hidden = true;
}

function insertMention(peer) {
  const ta = $('ta');
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos);
  const after = ta.value.slice(pos);
  const name = peerName(peer);
  const dupCount = state.mentionMatches.filter((p) => peerName(p) === name).length;
  const tag = dupCount > 1 ? `@${name}(${serverNameOf(peer)})` : `@${name}`;
  const replaced = before.replace(/(^|\s)@([^\s@]*)$/, `$1${tag} `);
  ta.value = replaced + after;
  ta.setSelectionRange(replaced.length, replaced.length);
  closeMentionMenu();
  autoSizeTextarea();
  ta.focus();
}

// ── Header ⋯ Menu (D10) ─────────────────────────────────────────────────────

function openMoreMenu(anchorBtn) {
  const menu = $('moreMenu');
  const desc = getRoomDescriptor(state.activeRoomId);
  if (!desc) return;

  const items = [];
  items.push(
    `<button type="button" class="menu-item" role="menuitem" data-menu="autoread"><span>답장 자동 읽기</span><span class="menu-val">${state.autoRead ? '켜짐' : '꺼짐'}</span></button>`,
  );
  if (desc.kind === 'group') {
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu="editgroup"><span>그룹 멤버·이름 편집</span></button>`);
  } else {
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu="newgroup"><span>그룹 대화방 초대</span></button>`);
  }
  if (desc.kind === 'agent') {
    items.push(
      `<button type="button" class="menu-item" role="menuitem" data-menu="mutepeer"><span>${desc.muted ? '봇 일시정지 해제' : '봇 일시정지'}</span></button>`,
    );
  }
  items.push('<div class="menu-sep"></div>');
  items.push(
    `<a class="menu-item" role="menuitem" href="/dashboard" target="_blank" rel="noopener noreferrer"><span>대시보드 열기 (토폴로지·음성·MCP)</span><span class="menu-val">↗</span></a>`,
  );
  items.push(`<button type="button" class="menu-item" role="menuitem" data-menu="token"><span>허브 토큰 설정</span></button>`);

  menu.innerHTML = items.join('');
  const rect = anchorBtn.getBoundingClientRect();
  menu.hidden = false;
  const top = Math.min(window.innerHeight - menu.offsetHeight - 10, rect.bottom + 6);
  const left = Math.max(10, Math.min(window.innerWidth - menu.offsetWidth - 10, rect.right - menu.offsetWidth));
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
}

function closeMoreMenu() {
  const menu = $('moreMenu');
  if (menu) menu.hidden = true;
}

// ── Group Create / Edit Modal ────────────────────────────────────────────────

function openGroupModal(editRoomId = null) {
  state.editingGroupId = editRoomId;
  const existing = editRoomId ? serverGroups().find((g) => g.id === editRoomId) : null;
  $('groupTitle').textContent = existing ? '그룹 대화방 편집' : '그룹 대화방 만들기';
  $('groupSaveBtn').textContent = existing ? '저장' : '만들기';
  $('groupNameInput').value = existing ? existing.name || '' : '';
  $('groupDeleteBtn').hidden = !existing;
  $('groupErr').hidden = true;

  const selected = new Set(existing ? existing.members || [] : []);
  const agents = agentPeers();
  $('groupMemberList').innerHTML = agents.length
    ? agents
        .map(
          (p) => `<label class="member-opt">
            <input type="checkbox" value="${escHtml(p.id)}" ${selected.has(p.id) ? 'checked' : ''}>
            <span><b>${escHtml(peerName(p))}</b></span>
            <span class="srv">${escHtml(serverNameOf(p))}</span>
          </label>`,
        )
        .join('')
    : '<div class="empty-list">등록된 봇이 없습니다.</div>';
  $('groupDialog').showModal();
}

// ── Hub Connection & Live Stream ─────────────────────────────────────────────

function applySnapshot(snap) {
  state.snapshot = snap;
  state.renderNowMs = Date.now();
  updateWorkClocksFromSnapshot(snap);

  if (callCtrl.active && callCtrl.peerId) {
    callCtrl.confirmHubMessages(messagesForRoom(callCtrl.chatRoomId));
    callCtrl.syncPeerActivity(peerById(callCtrl.peerId));
  }

  // If current room disappeared, fall back to 'all'
  if (!getRoomDescriptor(state.activeRoomId)) {
    state.activeRoomId = 'all';
  }
  markRoomRead(state.activeRoomId);
  renderList();
  renderHead();
  renderMessages(false);
}

async function refreshNow() {
  const snap = await fetchSnapshot();
  state.authRequired = false;
  applySnapshot(snap);
  return snap;
}

function connectHub() {
  if (state.stream) {
    try { state.stream.close(); } catch {}
    state.stream = null;
  }
  clearTimeout(state.reconnectTimer);
  updateHubConnectionUi(false, '허브 연결 중…');

  refreshNow()
    .then(() => {
      updateHubConnectionUi(true, '허브 연결됨');
      void fetchVoiceConfig().then((cfg) => { state.voiceConfig = cfg || {}; });
      void ensureRoomLoaded(state.activeRoomId);

      const es = openHubStream({
        onOpen: () => {
          updateHubConnectionUi(true, '허브 연결됨');
          void refreshNow().catch(() => {});
        },
        onSnapshot: (snap) => {
          updateHubConnectionUi(true, '허브 연결됨');
          applySnapshot(snap);
        },
        onMessage: (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (state.snapshot) {
            const recent = Array.isArray(state.snapshot.recent_messages) ? state.snapshot.recent_messages : [];
            if (!recent.some((m) => Number(m.id) === Number(msg.id))) {
              state.snapshot.recent_messages = [msg, ...recent].slice(0, 200);
            }
          }
          // Append into any matching loaded room cache
          for (const [rid, list] of state.roomMessages.entries()) {
            if (messageBelongsToRoom(msg, rid) && !list.some((m) => Number(m.id) === Number(msg.id))) {
              state.roomMessages.set(rid, [...list, msg]);
            }
          }
          // Notify active call (confirm saved utterances & receive turn replies)
          callCtrl.confirmHubMessages([msg]);
          callCtrl.onIncomingMessage(msg);

          // Auto-read incoming bot reply if enabled and not on call
          if (
            state.autoRead &&
            !callCtrl.active &&
            !isHumanSender(msg.from_id) &&
            messageBelongsToRoom(msg, state.activeRoomId)
          ) {
            void toggleMessageListen(msg);
          }

          markRoomRead(state.activeRoomId);
          renderList();
          renderMessages(false);
        },
        onError: () => {
          updateHubConnectionUi(false, '연결 끊김 · 재연결 중…');
        },
      });
      state.stream = es;
    })
    .catch((err) => {
      if (err.status === 401) {
        state.authRequired = true;
        updateHubConnectionUi(false, '토큰 필요');
        openAuthModal('허브 접속 토큰이 필요합니다.');
      } else {
        updateHubConnectionUi(false, '허브 연결 실패 · 재시도 중…');
        state.reconnectTimer = setTimeout(connectHub, 3500);
      }
    });
}

function openAuthModal(errText = '') {
  $('tokenInput').value = getToken();
  const errEl = $('authErr');
  errEl.textContent = errText;
  errEl.hidden = !errText;
  if (!$('authDialog').open) $('authDialog').showModal();
}

// ── Textarea Auto-size & Visual Viewport (Mobile Keyboard Safety — Criterion #10) ──

function autoSizeTextarea() {
  const ta = $('ta');
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(150, Math.max(38, ta.scrollHeight)) + 'px';
}

function syncVisualViewportHeight() {
  if (window.visualViewport) {
    document.documentElement.style.setProperty('--app-h', `${Math.round(window.visualViewport.height)}px`);
  }
}

// ── Event Wiring ─────────────────────────────────────────────────────────────

function bindEvents() {
  // Apply stored theme immediately
  document.documentElement.dataset.theme = getStoredTheme();

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncVisualViewportHeight);
    window.visualViewport.addEventListener('scroll', syncVisualViewportHeight);
    syncVisualViewportHeight();
  }

  // Click delegation
  document.addEventListener('click', (e) => {
    const closeDlg = e.target.closest('[data-close-dialog]');
    if (closeDlg) {
      const d = $(closeDlg.dataset.closeDialog);
      if (d && d.open) d.close();
      return;
    }

    // Close moreMenu if clicking outside
    if (!e.target.closest('#moreMenu') && !e.target.closest('#moreBtn')) {
      closeMoreMenu();
    }

    const btn = e.target.closest('button, a.menu-item');
    if (!btn) return;

    if (btn.id === 'themeBtn') {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      setStoredTheme(next);
      return;
    }
    if (btn.id === 'newGroupBtn') {
      openGroupModal(null);
      return;
    }
    if (btn.id === 'tokenBtn') {
      openAuthModal();
      return;
    }
    if (btn.id === 'clearTokenBtn') {
      setToken('');
      $('tokenInput').value = '';
      showToast('저장된 토큰을 삭제했습니다.');
      return;
    }
    if (btn.id === 'backBtn') {
      $('app').dataset.view = 'list';
      return;
    }
    if (btn.id === 'moreBtn') {
      if ($('moreMenu').hidden) openMoreMenu(btn);
      else closeMoreMenu();
      return;
    }
    if (btn.id === 'send') {
      void sendCurrentMessage();
      return;
    }
    if (btn.id === 'attachBtn') {
      $('fileInput').click();
      return;
    }
    if (btn.id === 'dictateBtn') {
      void toggleComposerDictation();
      return;
    }
    if (btn.id === 'replyCancelBtn') {
      state.replyTo = null;
      renderReplyAndAttachments();
      return;
    }
    if (btn.id === 'loadMoreBtn') {
      void loadOlderMessages(state.activeRoomId);
      return;
    }

    // Call controls
    if (btn.id === 'callbtn' && !btn.disabled) {
      const desc = getRoomDescriptor(state.activeRoomId);
      if (desc && desc.kind === 'agent') {
        if (callCtrl.active && callCtrl.peerId === desc.peerId) {
          // D8: Header button only reopens minimized panel; never hangs up!
          $('app').dataset.callmin = '0';
        } else {
          $('app').dataset.callmin = '0';
          void callCtrl.start(desc.peer, globalMaxMsgId());
        }
      }
      return;
    }
    if (btn.id === 'kmin') {
      $('app').dataset.callmin = '1';
      return;
    }
    if (btn.id === 'cbopen') {
      $('app').dataset.callmin = '0';
      if (callCtrl.peerId) openRoom('direct:' + callCtrl.peerId, true);
      return;
    }
    if (btn.id === 'cbend' || btn.id === 'kend') {
      void callCtrl.end();
      return;
    }
    if (btn.id === 'kmute') {
      void callCtrl.toggleMute();
      return;
    }
    if (btn.id === 'kspk') {
      callCtrl.toggleSpeaker();
      return;
    }
    if (btn.id === 'kbarge') {
      callCtrl.bargeIn();
      return;
    }
    if (btn.id === 'kaction') {
      void callCtrl.handleRecoveryAction();
      return;
    }
    if (btn.id === 'ktalkbtn') {
      void callCtrl.toggleTurnSpeak();
      return;
    }
    if (btn.id === 'ktalkcancel') {
      void callCtrl.cancelSpeak();
      return;
    }
    if (btn.id === 'kturnmode') {
      void callCtrl.toggleTurnModeSwitch();
      return;
    }

    // Room selection & filter
    if (btn.dataset.roomId) {
      openRoom(btn.dataset.roomId, true);
      return;
    }
    if (btn.dataset.filter) {
      state.filter = btn.dataset.filter;
      renderList();
      return;
    }

    // Message actions
    if (btn.dataset.expandId) {
      const id = Number(btn.dataset.expandId);
      if (state.expandedMsgIds.has(id)) state.expandedMsgIds.delete(id);
      else state.expandedMsgIds.add(id);
      renderMessages(false);
      return;
    }
    if (btn.dataset.cancelId) {
      void handleCancelQueued([Number(btn.dataset.cancelId)]);
      return;
    }
    if (btn.dataset.cancelIds) {
      const ids = btn.dataset.cancelIds.split(',').map(Number).filter(Boolean);
      void handleCancelQueued(ids);
      return;
    }
    if (btn.dataset.interruptPeer) {
      void handleInterrupt(btn.dataset.interruptPeer);
      return;
    }
    if (btn.dataset.retryClient) {
      void sendCurrentMessage(btn.dataset.retryClient);
      return;
    }
    if (btn.dataset.dropClient) {
      state.optimistic = state.optimistic.filter((o) => o.clientId !== btn.dataset.dropClient);
      renderMessages(false);
      return;
    }
    if (btn.dataset.previewId) {
      void openAttachmentPreview(btn.dataset.previewId, btn.dataset.previewName, btn.dataset.previewMime);
      return;
    }
    if (btn.dataset.downloadId) {
      void downloadAttachment(btn.dataset.downloadId, btn.dataset.downloadName);
      return;
    }
    if (btn.dataset.listenId) {
      const id = Number(btn.dataset.listenId);
      const msg = messagesForRoom(state.activeRoomId).find((m) => Number(m.id) === id);
      if (msg) void toggleMessageListen(msg);
      return;
    }
    if (btn.dataset.replyId) {
      const id = Number(btn.dataset.replyId);
      const msg = messagesForRoom(state.activeRoomId).find((m) => Number(m.id) === id);
      if (msg) {
        const sender = peerById(msg.from_id);
        state.replyTo = {
          id: msg.id,
          senderName: sender ? peerName(sender) : (msg.from_alias || '봇'),
          text: msg.text || '',
        };
        renderReplyAndAttachments();
        $('ta').focus();
      }
      return;
    }
    if (btn.dataset.removeAtt !== undefined) {
      state.pendingAttachments.splice(Number(btn.dataset.removeAtt), 1);
      renderReplyAndAttachments();
      return;
    }
    if (btn.dataset.mentionIdx !== undefined) {
      const p = state.mentionMatches[Number(btn.dataset.mentionIdx)];
      if (p) insertMention(p);
      return;
    }

    // ⋯ Menu actions
    if (btn.dataset.menu) {
      const action = btn.dataset.menu;
      closeMoreMenu();
      if (action === 'autoread') {
        state.autoRead = !state.autoRead;
        setAutoRead(state.autoRead);
        showToast(state.autoRead ? '답장 자동 읽기를 켰습니다.' : '답장 자동 읽기를 껐습니다.');
      } else if (action === 'newgroup') {
        openGroupModal(null);
      } else if (action === 'editgroup') {
        openGroupModal(state.activeRoomId);
      } else if (action === 'token') {
        openAuthModal();
      } else if (action === 'mutepeer') {
        const desc = getRoomDescriptor(state.activeRoomId);
        if (desc && desc.kind === 'agent') {
          void patchPeer(desc.peerId, { muted: !desc.muted })
            .then(() => {
              showToast(!desc.muted ? `${desc.name} 일시정지됨` : `${desc.name} 일시정지 해제됨`);
              return refreshNow();
            })
            .catch((err) => showToast(`변경 실패: ${err.message}`));
        }
      }
      return;
    }

    if (btn.id === 'groupDeleteBtn' && state.editingGroupId) {
      const gid = state.editingGroupId;
      void deleteChatRoom(gid)
        .then(() => {
          $('groupDialog').close();
          if (state.activeRoomId === gid) openRoom('all', false);
          showToast('그룹 대화방을 삭제했습니다.');
          return refreshNow();
        })
        .catch((err) => {
          $('groupErr').textContent = err.message;
          $('groupErr').hidden = false;
        });
    }
  });

  // Search input
  $('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderList();
  });
  $('searchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = $('list').querySelector('.room');
      if (first && first.dataset.roomId) {
        e.preventDefault();
        openRoom(first.dataset.roomId, true);
        $('ta').focus();
      }
    } else if (e.key === 'Escape') {
      state.searchQuery = '';
      e.target.value = '';
      renderList();
      e.target.blur();
    }
  });

  // Composer textarea
  const ta = $('ta');
  ta.addEventListener('input', () => {
    autoSizeTextarea();
    updateMentionMenu();
  });
  ta.addEventListener('keydown', (e) => {
    if (state.mentionMatches.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.mentionIndex = (state.mentionIndex + 1) % state.mentionMatches.length;
        updateMentionMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.mentionIndex = (state.mentionIndex - 1 + state.mentionMatches.length) % state.mentionMatches.length;
        updateMentionMenu();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insertMention(state.mentionMatches[state.mentionIndex]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMentionMenu();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendCurrentMessage();
    }
  });

  // File input, drag-drop, paste
  $('fileInput').addEventListener('change', (e) => {
    void handleUploadFiles(e.target.files);
    e.target.value = '';
  });
  $('composer').addEventListener('dragover', (e) => { e.preventDefault(); });
  $('composer').addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.length) void handleUploadFiles(e.dataTransfer.files);
  });
  ta.addEventListener('paste', (e) => {
    const files = e.clipboardData?.files;
    if (files && files.length) void handleUploadFiles(files);
  });

  // Auth form
  $('authForm').addEventListener('submit', (e) => {
    e.preventDefault();
    setToken($('tokenInput').value);
    $('authDialog').close();
    connectHub();
  });

  // Group form
  $('groupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('groupNameInput').value.trim();
    const members = [...$('groupMemberList').querySelectorAll('input[type="checkbox"]:checked')].map((el) => el.value);
    const errEl = $('groupErr');
    if (members.length < 1) {
      errEl.textContent = '최소 1개 이상의 봇을 선택해 주세요.';
      errEl.hidden = false;
      return;
    }
    try {
      let room;
      if (state.editingGroupId) {
        room = await patchChatRoom(state.editingGroupId, { name, members });
      } else {
        // PLAN.md Risk #3: bot_relay defaults to false
        room = await createChatRoom({ name, members, bot_relay: false });
      }
      $('groupDialog').close();
      await refreshNow();
      if (room && room.id) openRoom(room.id, true);
    } catch (err) {
      errEl.textContent = err.message || '저장 실패';
      errEl.hidden = false;
    }
  });

  // Global keyboard shortcuts (D11 & Criterion #10: room nav, send, hangup via keyboard)
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      $('app').dataset.view = 'list';
      $('searchInput').focus();
      $('searchInput').select();
      return;
    }
    if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const rows = [...$('list').querySelectorAll('.room')];
      if (!rows.length) return;
      const curIdx = rows.findIndex((r) => r.dataset.roomId === state.activeRoomId);
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const next = rows[(curIdx + delta + rows.length) % rows.length];
      if (next?.dataset.roomId) openRoom(next.dataset.roomId, true);
      return;
    }
    if (e.key === 'Escape') {
      if (!$('moreMenu').hidden) { closeMoreMenu(); return; }
      if (state.mentionMatches.length) { closeMentionMenu(); return; }
      if (e.shiftKey && callCtrl.active) {
        e.preventDefault();
        void callCtrl.end();
      }
    }
  });

  // 1-second unified elapsed timer ticker (D3 & Criterion #3: identical elapsed across list, header, bottom banner!)
  setInterval(() => {
    const tickNow = Date.now();
    state.renderNowMs = tickNow;
    if (state.workClock.size > 0) {
      document.querySelectorAll('[data-el]').forEach((node) => {
        const pid = node.dataset.el;
        const clk = getWorkElapsed(pid, tickNow);
        if (!clk) return;
        const formatted = formatElapsedKo(clk.sec) + (clk.isPlus ? '+' : '');
        node.textContent = node.classList.contains('st') ? `작업 중 ${formatted}` : formatted;
      });
    }
    if (callCtrl.active) {
      const lbl = document.querySelector('#callbtn .lbl');
      if (lbl && state.activeRoomId === 'direct:' + callCtrl.peerId) {
        lbl.textContent = '통화 중 ' + formatMmSs(callCtrl.getElapsedSec());
      }
    }
  }, 1000);
}

// ── Boot ─────────────────────────────────────────────────────────────────────

bindEvents();
if (window.innerWidth > 820) {
  $('app').dataset.view = 'chat';
}
connectHub();
