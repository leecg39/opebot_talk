// Voice Call Controller — Stage 2 (Turn Call) + Stage 3 (LiveKit WebRTC)
// Implements UI-SPEC D8, D9, D9-1 with strict state verification.

import {
  requestCallToken,
  transcribeAudioBlob,
  fetchTtsAudioBlob,
  postMessage,
} from './api.js';
import { cleanTextForSpeech, escHtml } from './markdown.js';

const LK_CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/livekit-client@2/dist/livekit-client.umd.min.js',
  'https://unpkg.com/livekit-client@2/dist/livekit-client.umd.min.js',
];

let lkSdkPromise = null;

function loadLiveKitSdk() {
  if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
  if (lkSdkPromise) return lkSdkPromise;
  lkSdkPromise = new Promise((resolve, reject) => {
    let idx = 0;
    const tryNext = () => {
      if (idx >= LK_CDN_URLS.length) {
        lkSdkPromise = null;
        reject(new Error('livekit-client SDK를 불러올 수 없습니다.'));
        return;
      }
      const s = document.createElement('script');
      s.src = LK_CDN_URLS[idx++];
      s.async = true;
      s.onload = () => {
        if (window.LivekitClient) resolve(window.LivekitClient);
        else tryNext();
      };
      s.onerror = () => {
        s.remove();
        tryNext();
      };
      document.head.appendChild(s);
    };
    tryNext();
  });
  return lkSdkPromise;
}

export function formatMmSs(sec) {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

export function formatElapsedKo(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return m ? `${m}분 ${s % 60}초` : `${s}초`;
}

const STATE_COPY = {
  connecting: ['연결 중…', '통화를 연결하고 있습니다.', null],
  listening: ['듣는 중…', '말씀하세요. 말을 멈추면 봇에게 전달됩니다.', null],
  waiting_reply: ['답변 대기 중…', '메시지가 허브에 저장됐습니다. 봇이 작업을 시작하면 상태가 바뀝니다.', null],
  thinking: ['작업 중', '봇이 일을 하고 있습니다. 답이 준비되면 바로 말합니다.', null],
  speaking: ['말하는 중', '말 끊기를 누르거나 그냥 말하면 멈춥니다.', null],
  reconnecting: ['다시 연결 중…', '네트워크가 불안정합니다. 지금까지 나눈 대화는 저장되어 있습니다.', null],
  micdenied: [
    '마이크를 쓸 수 없습니다',
    '브라우저가 마이크를 막았습니다. 주소창의 마이크 권한을 허용한 뒤 다시 시도하세요.',
    '다시 시도',
  ],
  blocked: [
    '소리가 꺼져 있습니다',
    '브라우저가 자동 재생을 막았습니다. 답은 아래 자막과 대화에 글로 나옵니다.',
    '눌러서 소리 켜기',
  ],
  error: [
    '음성 처리에 실패했습니다',
    '방금 한 말이 전달되지 않았을 수 있습니다. 대화에서 확인하세요.',
    '다시 시도',
  ],
};

const ERROR_STATES = new Set(['micdenied', 'blocked', 'error']);

function isMicPermissionError(err) {
  const name = String(err?.name || '');
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    msg.includes('permission') ||
    msg.includes('not-allowed') ||
    msg.includes('denied')
  );
}

function isAutoplayError(err) {
  const name = String(err?.name || '');
  const msg = String(err?.message || err || '').toLowerCase();
  return name === 'NotAllowedError' || msg.includes('autoplay') || msg.includes('user didn\'t interact') || msg.includes('gesture');
}

export class CallController {
  constructor(deps) {
    // deps: { getVoiceConfig, getMePeer, getPeerById, getServerName, getShortName, onStateChange, onCallSessionEvent, onRefreshNeeded }
    this.deps = deps;
    this.active = false;
    this.mode = 'livekit'; // 'livekit' | 'turn'
    this.turnMode = 'auto'; // 'auto' | 'ptt' (LiveKit)
    this.state = 'connecting';
    this.customHint = '';
    this.peerId = null;
    this.peerName = '';
    this.serverName = '';
    this.shortName = '';
    this.voiceId = '';
    this.voiceLabel = '';
    this.chatRoomId = '';
    this.muted = false;
    this.speakerOn = true;
    this.startedAt = 0;
    this.thinkingSince = 0;
    this.captions = []; // { id, role: 'me'|'bot'|'sys', text, saved?: boolean, failed?: boolean, interim?: boolean }
    this.renderedBotMsgIds = new Set();
    this.spokenMsgIds = new Set();
    this.lastSeenMsgId = 0;

    // LiveKit runtime
    this.room = null;
    this.pendingBotSpeaking = false;
    this.blockedAudios = [];
    this.pttSpeaking = false;
    this.pttMuteTimer = null;

    // Turn runtime
    this.turnRecording = false;
    this.turnMediaStream = null;
    this.turnMediaRecorder = null;
    this.turnMediaChunks = [];
    this.turnSpeechRec = null;
    this.turnDraftText = '';
    this.activeAudio = null;
    this.activeAudioUrl = '';
    this.activeTtsAbort = null;
    this.blockedTurnAudio = null;

    this.timerId = null;
    this.lastTok = null;

    // Network offline/online listeners for reliable reconnecting indicator
    this._onOffline = () => {
      if (this.active) this.setState('reconnecting');
    };
    this._onOnline = () => {
      if (this.active && this.state === 'reconnecting') {
        if (this.mode === 'turn') this.setState('listening');
      }
    };
    window.addEventListener('offline', this._onOffline);
    window.addEventListener('online', this._onOnline);
  }

  getElapsedSec() {
    if (!this.active || !this.startedAt) return 0;
    return Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
  }

  getThinkingSec() {
    if (!this.thinkingSince) return 0;
    return Math.max(0, Math.floor((Date.now() - this.thinkingSince) / 1000));
  }

  setState(next, customHint = '') {
    if (next === 'thinking' && this.state !== 'thinking') {
      this.thinkingSince = Date.now();
    } else if (next !== 'thinking') {
      this.thinkingSince = 0;
    }
    this.state = next;
    this.customHint = customHint;
    this.render();
    this.deps.onStateChange && this.deps.onStateChange(this);
  }

  addCaption(role, text, opts = {}) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    // Remove interim if finalizing user speech
    if (role === 'me' && !opts.interim) {
      this.captions = this.captions.filter((c) => !c.interim);
    }
    const item = {
      id: opts.id || String(Date.now() + Math.random()),
      role,
      text: clean,
      saved: Boolean(opts.saved),
      sending: Boolean(opts.sending),
      failed: Boolean(opts.failed),
      interim: Boolean(opts.interim),
      afterMsgId: Number(opts.afterMsgId || 0),
      hubMsgId: opts.hubMsgId ? Number(opts.hubMsgId) : null,
    };
    this.captions.push(item);
    if (this.captions.length > 60) this.captions.shift();
    this.renderCaptions();
    return item;
  }

  confirmHubMessages(msgs) {
    if (!this.active || !Array.isArray(msgs) || !msgs.length) return;
    const pending = this.captions.filter((c) => c.role === 'me' && c.sending && !c.saved);
    if (!pending.length) return;
    const claimedIds = new Set(this.captions.map((c) => c.hubMsgId).filter(Boolean));
    let changed = false;
    for (const cap of pending) {
      const match = msgs.find((m) => {
        if (!m || m.id == null) return false;
        const mid = Number(m.id);
        if (mid <= cap.afterMsgId || claimedIds.has(mid)) return false;
        if (m.to_id !== this.peerId) return false;
        const mRoom = String(m.room_id || '');
        if (mRoom && mRoom !== this.chatRoomId && mRoom !== ('direct:' + this.peerId)) return false;
        return String(m.text || '').trim() === cap.text;
      });
      if (match) {
        cap.sending = false;
        cap.saved = true;
        cap.failed = false;
        cap.hubMsgId = Number(match.id);
        claimedIds.add(cap.hubMsgId);
        changed = true;
        this.deps.onCallSessionEvent && this.deps.onCallSessionEvent({
          type: 'message_id',
          messageId: cap.hubMsgId,
          roomId: this.chatRoomId,
        });
      }
    }
    if (changed) this.renderCaptions();
  }

  syncPeerActivity(peer) {
    if (!this.active || !peer || peer.id !== this.peerId) return;
    if (this.mode === 'turn') {
      // Turn mode: only switch waiting_reply -> thinking when the bot actually reports activity === 'working'
      if (peer.activity === 'working' && this.state === 'waiting_reply') {
        this.setState('thinking');
      } else if (peer.activity !== 'working' && this.state === 'thinking') {
        this.setState('waiting_reply');
      }
    }
  }

  upsertInterim(text) {
    const clean = String(text || '').trim();
    const idx = this.captions.findIndex((c) => c.interim);
    if (!clean) {
      if (idx >= 0) {
        this.captions.splice(idx, 1);
        this.renderCaptions();
      }
      return;
    }
    if (idx >= 0) {
      this.captions[idx].text = clean;
    } else {
      this.captions.push({ id: 'interim', role: 'me', text: clean, interim: true, saved: false });
    }
    this.renderCaptions();
  }

  async start(peer, currentMaxMsgId = 0) {
    if (!peer) return;
    if (this.active && this.peerId === peer.id) {
      this.deps.onStateChange && this.deps.onStateChange(this);
      return;
    }
    if (this.active) await this.end({ silent: true });

    this.active = true;
    this.peerId = peer.id;
    this.peerName = peer.display_name || peer.alias || peer.id;
    this.serverName = this.deps.getServerName(peer) || '기타';
    this.shortName = this.deps.getShortName(this.peerName);
    this.chatRoomId = 'direct:' + peer.id;
    this.voiceId = String(peer.effective_voice_id || peer.voice_id || '');
    this.voiceLabel = String(peer.effective_voice_label || peer.voice_label || '');
    this.muted = false;
    this.speakerOn = true;
    this.startedAt = Date.now();
    this.thinkingSince = 0;
    this.captions = [];
    this.renderedBotMsgIds.clear();
    this.spokenMsgIds.clear();
    this.lastSeenMsgId = currentMaxMsgId;
    this.pendingBotSpeaking = false;
    this.blockedAudios = [];
    this.blockedTurnAudio = null;
    this.mode = 'livekit';
    this.turnMode = 'auto';

    this.deps.onCallSessionEvent && this.deps.onCallSessionEvent({
      type: 'start',
      peerId: this.peerId,
      roomId: this.chatRoomId,
      startedAt: this.startedAt,
    });

    this.setState('connecting');
    this.startTimer();

    try {
      const cfg = this.deps.getVoiceConfig() || {};
      const lang = cfg.language || 'ko';
      const tok = await requestCallToken(peer.id, this.chatRoomId, lang);
      if (!this.active || this.peerId !== peer.id) return;
      this.lastTok = tok;

      if (tok.peer_label) this.peerName = String(tok.peer_label);
      if (tok.chat_room_id) this.chatRoomId = String(tok.chat_room_id);
      if (tok.voice_id) this.voiceId = String(tok.voice_id);
      if (tok.voice_label) this.voiceLabel = String(tok.voice_label);

      if (tok.mode === 'livekit' && tok.worker_online !== false && tok.url && tok.token) {
        await this.connectLiveKit(tok);
      } else {
        const hint =
          tok.mode === 'livekit' && tok.worker_online === false
            ? '실시간 통화 워커가 오프라인이라 턴제로 연결됐습니다. 아래 버튼을 눌러 말씀하세요.'
            : '아래 버튼을 눌러 말씀하시면 봇이 음성으로 답합니다.';
        this.enterTurnMode(hint);
      }
    } catch (err) {
      if (!this.active) return;
      if (isMicPermissionError(err)) {
        this.setState('micdenied');
      } else {
        this.enterTurnMode('실시간 통화 연결을 사용할 수 없어 턴제로 전환됐습니다.');
      }
    }
  }

  startTimer() {
    if (this.timerId) clearInterval(this.timerId);
    this.timerId = setInterval(() => {
      if (!this.active) return;
      this.renderTimers();
      this.deps.onStateChange && this.deps.onStateChange(this);
    }, 1000);
  }

  async connectLiveKit(tok) {
    const LK = await loadLiveKitSdk();
    if (!this.active) return;
    const room = new LK.Room({ adaptiveStream: false, dynacast: false });
    this.room = room;
    const decoder = new TextDecoder();

    const mount = document.getElementById('callAudioMount');

    const attachAudioPlaybackListeners = (audioEl) => {
      audioEl.addEventListener('playing', () => {
        if (!this.active || this.room !== room) return;
        this.blockedAudios = this.blockedAudios.filter((a) => a !== audioEl);
        if (this.pendingBotSpeaking || this.state === 'blocked') {
          this.pendingBotSpeaking = false;
          this.setState('speaking');
        }
      });
    };

    room.on(LK.RoomEvent.TrackSubscribed, (track, pub) => {
      const audioKind = (LK.Track && LK.Track.Kind && LK.Track.Kind.Audio) || 'audio';
      if (!track || track.kind !== audioKind) return;
      const audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.muted = !this.speakerOn;
      audioEl.setAttribute('autoplay', '');
      audioEl.setAttribute('playsinline', '');
      if (pub?.trackSid) audioEl.dataset.trackSid = pub.trackSid;
      attachAudioPlaybackListeners(audioEl);
      track.attach(audioEl);
      if (mount) mount.appendChild(audioEl);
      const p = audioEl.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          if (!this.active || this.room !== room) return;
          if (isAutoplayError(err)) {
            if (!this.blockedAudios.includes(audioEl)) this.blockedAudios.push(audioEl);
            this.setState('blocked');
          }
        });
      }
    });

    room.on(LK.RoomEvent.TrackUnsubscribed, (track) => {
      try {
        for (const node of track.detach()) {
          try { node.pause(); node.srcObject = null; } catch {}
          this.blockedAudios = this.blockedAudios.filter((a) => a !== node);
          node.remove();
        }
      } catch {}
    });

    room.on(LK.RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (!this.active || this.room !== room) return;
      if (topic && topic !== 'call.event') return;
      try {
        const text = typeof payload === 'string' ? payload : decoder.decode(payload);
        const ev = JSON.parse(text);
        this.handleLiveKitEvent(ev);
      } catch {}
    });

    if (LK.RoomEvent.Reconnecting) {
      room.on(LK.RoomEvent.Reconnecting, () => {
        if (this.active && this.room === room) this.setState('reconnecting');
      });
    }
    if (LK.RoomEvent.Reconnected) {
      room.on(LK.RoomEvent.Reconnected, () => {
        if (this.active && this.room === room) this.setState('listening');
      });
    }
    room.on(LK.RoomEvent.Disconnected, () => {
      if (this.room === room) {
        this.room = null;
        this.clearAudioMount();
        if (this.active) {
          this.setState('reconnecting', '통화 연결이 끊어졌습니다. 다시 시도하거나 종료하세요.');
        }
      }
    });

    await room.connect(tok.url, tok.token);
    if (!this.active) {
      try { await room.disconnect(); } catch {}
      return;
    }

    this.mode = 'livekit';
    try {
      await room.localParticipant.setMicrophoneEnabled(true, {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
      this.muted = false;
      this.setState('listening');
    } catch (err) {
      if (isMicPermissionError(err)) {
        this.muted = true;
        this.setState('micdenied');
      } else {
        throw err;
      }
    }
  }

  hasPlayingRemoteAudio() {
    const mount = document.getElementById('callAudioMount');
    if (!mount) return false;
    const audios = mount.querySelectorAll('audio');
    for (const a of audios) {
      if (!a.paused && !a.ended && a.readyState >= 2) return true;
    }
    return false;
  }

  sendControl(cmd) {
    if (!this.room || !this.room.localParticipant) return;
    try {
      const encoded = new TextEncoder().encode(JSON.stringify(cmd));
      void this.room.localParticipant.publishData(encoded, { reliable: true, topic: 'call.control' });
    } catch {}
  }

  handleLiveKitEvent(ev) {
    if (!ev || typeof ev !== 'object' || !this.active) return;
    switch (ev.type) {
      case 'ready': {
        if (ev.peer_label) this.peerName = String(ev.peer_label);
        if (ev.voice_label) this.voiceLabel = String(ev.voice_label);
        this.pendingBotSpeaking = false;
        if (this.state !== 'micdenied' && this.state !== 'blocked') {
          this.setState('listening');
        } else {
          this.render();
        }
        break;
      }
      case 'interim': {
        this.upsertInterim(ev.text || '');
        break;
      }
      case 'user_sent': {
        // Codex review fix: worker.py L751 emits user_sent BEFORE hub POST (L753).
        // Show '전송 중…' first and promote to '✓ 대화에 저장됨' only when confirmed in hub message history (id > afterMsgId).
        this.upsertInterim('');
        const baselineId = this.deps.getMaxMsgId ? this.deps.getMaxMsgId() : this.lastSeenMsgId;
        if (ev.text) this.addCaption('me', ev.text, { sending: true, saved: false, afterMsgId: baselineId });
        this.setState('waiting_reply', '허브에 발화를 저장하는 중…');
        this.deps.onRefreshNeeded && this.deps.onRefreshNeeded();
        break;
      }
      case 'bot_thinking':
      case 'bot_filler': {
        this.setState('thinking');
        break;
      }
      case 'bot_speaking': {
        const msgId = ev.message_id != null ? String(ev.message_id) : '';
        if (ev.text && (!msgId || !this.renderedBotMsgIds.has(msgId))) {
          if (msgId) this.renderedBotMsgIds.add(msgId);
          this.addCaption('bot', ev.text);
        }
        if (msgId) {
          this.deps.onCallSessionEvent && this.deps.onCallSessionEvent({
            type: 'message_id',
            messageId: Number(msgId),
            roomId: this.chatRoomId,
          });
        }
        this.deps.onRefreshNeeded && this.deps.onRefreshNeeded();

        // D9 & Criterion #6: Only show 'speaking' once bot audio is actually playing!
        if (this.blockedAudios.length > 0) {
          this.pendingBotSpeaking = true;
          this.setState('blocked');
        } else if (this.hasPlayingRemoteAudio()) {
          this.pendingBotSpeaking = false;
          this.setState('speaking');
        } else {
          // Wait for remote audio element 'playing' event; try playing attached elements if paused
          this.pendingBotSpeaking = true;
          const mount = document.getElementById('callAudioMount');
          const audios = mount ? [...mount.querySelectorAll('audio')] : [];
          for (const a of audios) {
            if (a.paused) {
              const p = a.play();
              if (p && typeof p.catch === 'function') {
                p.catch((err) => {
                  if (isAutoplayError(err)) {
                    if (!this.blockedAudios.includes(a)) this.blockedAudios.push(a);
                    this.setState('blocked');
                  }
                });
              }
            }
          }
          // Remain in thinking (with caption visible) until actual audio playback starts
          this.render();
        }
        break;
      }
      case 'bot_done': {
        this.pendingBotSpeaking = false;
        if (this.state !== 'micdenied' && this.state !== 'blocked') {
          this.setState('listening');
        }
        break;
      }
      case 'barge_in': {
        this.pendingBotSpeaking = false;
        this.setState('listening', '말 끊기 감지 · 듣고 있습니다…');
        break;
      }
      case 'error': {
        this.pendingBotSpeaking = false;
        this.upsertInterim('');
        const lastMe = [...this.captions].reverse().find((c) => c.role === 'me');
        if (lastMe && !lastMe.saved) {
          lastMe.sending = false;
          lastMe.failed = true;
        }
        this.setState('error', String(ev.message || STATE_COPY.error[1]));
        break;
      }
      case 'ptt_empty': {
        this.pttSpeaking = false;
        this.upsertInterim('');
        this.setState('listening', '인식된 음성이 없습니다. 다시 눌러 말씀하세요.');
        break;
      }
    }
  }

  enterTurnMode(hint = '') {
    this.mode = 'turn';
    this.muted = false;
    this.turnRecording = false;
    this.setState('listening', hint || '아래 버튼을 눌러 말씀하시면 봇이 음성으로 답합니다.');
  }

  async stopTurnMicOnly() {
    this.turnRecording = false;
    if (this.turnSpeechRec) {
      const r = this.turnSpeechRec;
      this.turnSpeechRec = null;
      try { r.onend = null; r.onerror = null; r.stop(); } catch {}
    }
    if (this.turnMediaRecorder) {
      const rec = this.turnMediaRecorder;
      this.turnMediaRecorder = null;
      try { rec.onstop = null; if (rec.state !== 'inactive') rec.stop(); } catch {}
    }
    if (this.turnMediaStream) {
      const st = this.turnMediaStream;
      this.turnMediaStream = null;
      try { st.getTracks().forEach((tr) => tr.stop()); } catch {}
    }
    this.turnMediaChunks = [];
    this.turnDraftText = '';
    this.upsertInterim('');
  }

  stopTurnPlayback() {
    if (this.activeTtsAbort) {
      try { this.activeTtsAbort.abort(); } catch {}
      this.activeTtsAbort = null;
    }
    if (this.activeAudio) {
      try {
        this.activeAudio.onplaying = null;
        this.activeAudio.onended = null;
        this.activeAudio.onerror = null;
        this.activeAudio.pause();
        this.activeAudio.src = '';
      } catch {}
      this.activeAudio = null;
    }
    if (this.activeAudioUrl) {
      try { URL.revokeObjectURL(this.activeAudioUrl); } catch {}
      this.activeAudioUrl = '';
    }
    this.blockedTurnAudio = null;
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
  }

  async toggleTurnSpeak() {
    if (!this.active) return;
    if (this.mode === 'livekit' && this.turnMode === 'ptt') {
      return this.toggleLiveKitPtt();
    }
    if (this.mode !== 'turn') return;
    if (this.state === 'speaking') this.stopTurnPlayback();

    if (this.turnRecording) {
      this.turnRecording = false;
      if (this.turnMediaRecorder) {
        const rec = this.turnMediaRecorder;
        this.turnMediaRecorder = null;
        const stream = this.turnMediaStream;
        this.turnMediaStream = null;
        const blob = await new Promise((resolve) => {
          try {
            rec.onstop = () => {
              const mime = rec.mimeType || 'audio/webm';
              resolve(new Blob(this.turnMediaChunks, { type: mime }));
              this.turnMediaChunks = [];
            };
            if (rec.state !== 'inactive') rec.stop();
            else resolve(null);
          } catch {
            resolve(null);
          }
        });
        try { stream?.getTracks().forEach((tr) => tr.stop()); } catch {}
        if (!this.active) return;
        if (blob && blob.size >= 64) {
          this.setState('thinking', '음성을 글로 바꾸는 중…');
          try {
            const cfg = this.deps.getVoiceConfig() || {};
            const transcript = await transcribeAudioBlob(blob, cfg.language || 'ko');
            if (!this.active) return;
            if (transcript) {
              await this.sendTurnUtterance(transcript);
            } else {
              this.setState('listening', '음성이 인식되지 않았습니다. 다시 눌러 말씀하세요.');
            }
          } catch (err) {
            if (!this.active) return;
            this.setState('error', '음성 변환에 실패했습니다. 다시 시도하거나 대화창에 입력해 주세요.');
          }
        } else {
          this.setState('listening');
        }
        return;
      }

      if (this.turnSpeechRec) {
        const r = this.turnSpeechRec;
        this.turnSpeechRec = null;
        const draft = this.turnDraftText.trim();
        this.turnDraftText = '';
        try { r.onend = null; r.stop(); } catch {}
        this.upsertInterim('');
        if (draft) await this.sendTurnUtterance(draft);
        else this.setState('listening');
        return;
      }
      this.setState('listening');
      return;
    }

    // Start recording (Cloud STT preferred if enabled, else Web Speech API)
    const cfg = this.deps.getVoiceConfig() || {};
    const useCloudStt = Boolean(cfg.direct_stt_enabled && navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined');
    if (useCloudStt) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (!this.active) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        this.turnMediaStream = stream;
        this.turnMediaChunks = [];
        const mime =
          ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find(
            (m) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m),
          ) || '';
        const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        this.turnMediaRecorder = rec;
        rec.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) this.turnMediaChunks.push(ev.data);
        };
        rec.start(250);
        this.turnRecording = true;
        this.setState('listening', '녹음 중… 말씀을 마친 뒤 버튼을 다시 누르세요.');
      } catch (err) {
        if (isMicPermissionError(err)) this.setState('micdenied');
        else this.setState('error', '마이크를 시작할 수 없습니다.');
      }
      return;
    }

    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      this.setState('error', '이 브라우저는 음성 인식을 지원하지 않습니다. 대시보드에서 클라우드 STT를 설정하거나 Chrome을 사용하세요.');
      return;
    }

    this.turnDraftText = '';
    const rec = new SR();
    this.turnSpeechRec = rec;
    rec.lang = cfg.language === 'en' ? 'en-US' : 'ko-KR';
    rec.interimResults = true;
    rec.continuous = true;
    rec.onresult = (event) => {
      if (!this.active) return;
      let finalPart = '';
      let interimPart = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const tr = event.results[i][0]?.transcript || '';
        if (event.results[i].isFinal) finalPart += tr;
        else interimPart += tr;
      }
      if (finalPart.trim()) {
        this.turnDraftText = (this.turnDraftText ? this.turnDraftText + ' ' : '') + finalPart.trim();
      }
      const preview = (this.turnDraftText + (interimPart.trim() ? ' ' + interimPart.trim() : '')).trim();
      this.upsertInterim(preview);
    };
    rec.onerror = (event) => {
      this.turnRecording = false;
      this.turnSpeechRec = null;
      if (!this.active) return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        this.setState('micdenied');
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        this.setState('error', `음성 인식 오류 (${event.error}).`);
      } else {
        this.setState('listening');
      }
    };
    rec.onend = () => {
      if (!this.active) return;
      if (this.turnRecording) {
        this.turnRecording = false;
        this.turnSpeechRec = null;
        const draft = this.turnDraftText.trim();
        this.turnDraftText = '';
        this.upsertInterim('');
        if (draft) void this.sendTurnUtterance(draft);
        else this.setState('listening');
      }
    };
    try {
      rec.start();
      this.turnRecording = true;
      this.setState('listening', '듣는 중… 말씀을 마치면 버튼을 다시 누르세요.');
    } catch (err) {
      this.turnSpeechRec = null;
      this.turnRecording = false;
      if (isMicPermissionError(err)) this.setState('micdenied');
      else this.setState('error', '마이크를 시작할 수 없습니다.');
    }
  }

  async sendTurnUtterance(rawText) {
    const clean = String(rawText || '').trim();
    if (!clean || !this.active || !this.peerId) {
      if (this.active) this.setState('listening');
      return;
    }
    const me = this.deps.getMePeer();
    const body = {
      text: clean,
      room_id: this.chatRoomId || ('direct:' + this.peerId),
      to_id: this.peerId,
    };
    if (me) body.from_id = me.id;

    try {
      const res = await postMessage(body);
      if (!this.active) return;
      // Confirmed saved in hub DB (201 + message id) → show ✓ 대화에 저장됨
      const savedId = res && res.id ? Number(res.id) : null;
      this.addCaption('me', clean, { saved: true, hubMsgId: savedId });
      if (savedId) {
        this.deps.onCallSessionEvent && this.deps.onCallSessionEvent({
          type: 'message_id',
          messageId: savedId,
          roomId: this.chatRoomId,
        });
      }
      // Codex review fix: enter 'waiting_reply' after send; only enter 'thinking' when peer.activity === 'working'
      const peer = this.deps.getPeerById ? this.deps.getPeerById(this.peerId) : null;
      this.setState(peer && peer.activity === 'working' ? 'thinking' : 'waiting_reply');
      this.deps.onRefreshNeeded && this.deps.onRefreshNeeded();
    } catch (err) {
      if (!this.active) return;
      this.addCaption('me', clean, { saved: false, failed: true });
      this.setState('error', '방금 한 말이 전달되지 않았을 수 있습니다. 대화에서 확인하세요.');
    }
  }

  onIncomingMessage(msg) {
    if (!this.active || this.mode !== 'turn' || !msg) return;
    if (msg.from_id !== this.peerId) return;
    const msgRoom = String(msg.room_id || '');
    if (msgRoom && msgRoom !== this.chatRoomId && msgRoom !== ('direct:' + this.peerId)) return;
    const bodyText = String(msg.text || '').trim();
    if (!bodyText) return;
    const msgId = Number(msg.id || 0);
    if (msgId > 0) {
      if (msgId <= this.lastSeenMsgId || this.spokenMsgIds.has(msgId)) return;
      this.lastSeenMsgId = msgId;
      this.spokenMsgIds.add(msgId);
      this.deps.onCallSessionEvent && this.deps.onCallSessionEvent({
        type: 'message_id',
        messageId: msgId,
        roomId: this.chatRoomId,
      });
    }
    this.addCaption('bot', bodyText);
    void this.playTurnReplyAudio(bodyText);
  }

  async playTurnReplyAudio(rawText) {
    this.stopTurnPlayback();
    const spoken = cleanTextForSpeech(rawText);
    if (!spoken) {
      if (this.active) this.setState('listening');
      return;
    }

    // Try hub cloud TTS first if configured, else fallback to Web Speech API
    const cfg = this.deps.getVoiceConfig() || {};
    const hasCloudTts = Boolean(cfg.tts_enabled || cfg.tts_provider);
    if (hasCloudTts) {
      const ac = new AbortController();
      this.activeTtsAbort = ac;
      try {
        const blob = await fetchTtsAudioBlob(spoken, {
          peerId: this.peerId,
          voice: this.voiceId,
          language: cfg.language || 'ko',
          signal: ac.signal,
        });
        if (!this.active || ac.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        this.activeAudioUrl = url;
        const audio = new Audio(url);
        audio.muted = !this.speakerOn;
        this.activeAudio = audio;
        audio.onplaying = () => {
          if (this.active && this.activeAudio === audio) {
            this.blockedTurnAudio = null;
            this.setState('speaking');
          }
        };
        audio.onended = () => {
          if (this.active && this.activeAudio === audio) {
            this.stopTurnPlayback();
            this.setState('listening');
          }
        };
        audio.onerror = () => {
          if (this.active && this.activeAudio === audio) {
            this.stopTurnPlayback();
            this.setState('error', '음성 재생에 실패했습니다. 답은 자막과 대화에서 확인할 수 있습니다.');
          }
        };
        try {
          await audio.play();
        } catch (playErr) {
          if (isAutoplayError(playErr)) {
            this.blockedTurnAudio = audio;
            this.setState('blocked');
          } else {
            throw playErr;
          }
        }
        return;
      } catch (err) {
        if (ac.signal.aborted || !this.active) return;
        // Fall through to browser speechSynthesis
      }
    }

    if ('speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined') {
      try {
        const utt = new SpeechSynthesisUtterance(spoken);
        utt.lang = (cfg.language === 'en') ? 'en-US' : 'ko-KR';
        utt.volume = this.speakerOn ? 1 : 0;
        utt.onstart = () => {
          if (this.active) this.setState('speaking');
        };
        utt.onend = () => {
          if (this.active && this.state === 'speaking') this.setState('listening');
        };
        utt.onerror = () => {
          if (this.active && this.state === 'speaking') this.setState('listening');
        };
        window.speechSynthesis.speak(utt);
        return;
      } catch {}
    }

    if (this.active) this.setState('listening');
  }

  async toggleLiveKitPtt() {
    if (!this.active || this.mode !== 'livekit' || this.turnMode !== 'ptt' || !this.room) return;
    if (this.pttMuteTimer) {
      clearTimeout(this.pttMuteTimer);
      this.pttMuteTimer = null;
    }
    if (!this.pttSpeaking) {
      this.pttSpeaking = true;
      this.muted = false;
      this.sendControl({ type: 'ptt_start' });
      try {
        await this.room.localParticipant.setMicrophoneEnabled(true, {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        });
        this.setState('listening', '말하는 중… 끝난 뒤 버튼을 다시 눌러 전송하세요.');
      } catch (err) {
        this.pttSpeaking = false;
        if (isMicPermissionError(err)) this.setState('micdenied');
        else this.setState('error', '마이크 시작에 실패했습니다.');
      }
      return;
    }
    this.pttSpeaking = false;
    this.sendControl({ type: 'ptt_commit' });
    this.setState('thinking', '말씀 정리 후 전송 중…');
    this.pttMuteTimer = setTimeout(() => {
      this.pttMuteTimer = null;
      if (this.active && this.mode === 'livekit' && this.turnMode === 'ptt' && !this.pttSpeaking) {
        try { void this.room?.localParticipant?.setMicrophoneEnabled(false); } catch {}
      }
    }, 320);
  }

  async cancelSpeak() {
    if (!this.active) return;
    if (this.mode === 'livekit' && this.turnMode === 'ptt') {
      this.pttSpeaking = false;
      this.sendControl({ type: 'ptt_cancel' });
      try { await this.room?.localParticipant?.setMicrophoneEnabled(false); } catch {}
      this.upsertInterim('');
      this.setState('listening', '취소됨 · 다시 눌러 말씀하세요.');
    } else if (this.mode === 'turn') {
      await this.stopTurnMicOnly();
      this.setState('listening', '취소됨 · 다시 눌러 말씀하세요.');
    }
  }

  async toggleTurnModeSwitch() {
    if (!this.active || this.mode !== 'livekit' || !this.room) return;
    this.turnMode = this.turnMode === 'ptt' ? 'auto' : 'ptt';
    this.pttSpeaking = false;
    this.sendControl({ type: 'set_mode', mode: this.turnMode });
    if (this.turnMode === 'ptt') {
      try { await this.room.localParticipant.setMicrophoneEnabled(false); } catch {}
      this.setState('listening', '무전기 모드 · 아래 버튼을 눌러 말씀하세요.');
    } else {
      if (!this.muted) {
        try {
          await this.room.localParticipant.setMicrophoneEnabled(true, {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          });
        } catch (err) {
          if (isMicPermissionError(err)) { this.setState('micdenied'); return; }
        }
      }
      this.setState('listening');
    }
  }

  async toggleMute() {
    if (!this.active || this.state === 'micdenied') return;
    if (this.mode === 'turn') {
      await this.toggleTurnSpeak();
      return;
    }
    if (!this.room || !this.room.localParticipant) return;
    const next = !this.muted;
    try {
      await this.room.localParticipant.setMicrophoneEnabled(
        !next,
        !next ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : undefined,
      );
      this.muted = next;
      this.render();
    } catch (err) {
      if (isMicPermissionError(err)) this.setState('micdenied');
    }
  }

  toggleSpeaker() {
    if (!this.active) return;
    this.speakerOn = !this.speakerOn;
    const mount = document.getElementById('callAudioMount');
    if (mount) {
      for (const a of mount.querySelectorAll('audio')) a.muted = !this.speakerOn;
    }
    if (this.activeAudio) this.activeAudio.muted = !this.speakerOn;
    this.render();
  }

  bargeIn() {
    if (!this.active || this.state !== 'speaking') return;
    if (this.mode === 'livekit') {
      this.sendControl({ type: 'interrupt' });
      this.pendingBotSpeaking = false;
      this.setState('listening', '말 끊기 요청됨 · 듣고 있습니다…');
    } else {
      this.stopTurnPlayback();
      this.setState('listening', '말 끊기 완료 · 다시 말씀하세요.');
    }
  }

  async handleRecoveryAction() {
    if (!this.active) return;
    if (this.state === 'blocked') {
      // User gesture unlocks audio playback
      let anyFailed = false;
      for (const a of [...this.blockedAudios]) {
        try {
          a.muted = !this.speakerOn;
          await a.play();
        } catch {
          anyFailed = true;
        }
      }
      if (this.blockedTurnAudio) {
        try {
          this.blockedTurnAudio.muted = !this.speakerOn;
          await this.blockedTurnAudio.play();
          this.blockedTurnAudio = null;
        } catch {
          anyFailed = true;
        }
      }
      if (!anyFailed) {
        this.blockedAudios = [];
        this.setState(this.pendingBotSpeaking ? 'speaking' : 'listening');
      }
      return;
    }
    if (this.state === 'micdenied') {
      if (this.mode === 'livekit' && this.room?.localParticipant) {
        try {
          await this.room.localParticipant.setMicrophoneEnabled(true, {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          });
          this.muted = false;
          this.setState('listening');
        } catch (err) {
          if (isMicPermissionError(err)) this.setState('micdenied');
          else this.setState('error');
        }
      } else {
        this.setState('listening');
        await this.toggleTurnSpeak();
      }
      return;
    }
    if (this.state === 'error') {
      this.setState('listening');
    }
  }

  clearAudioMount() {
    const mount = document.getElementById('callAudioMount');
    if (!mount) return;
    for (const a of [...mount.querySelectorAll('audio')]) {
      try { a.pause(); a.srcObject = null; a.src = ''; } catch {}
      a.remove();
    }
    this.blockedAudios = [];
  }

  async end({ silent = false } = {}) {
    const wasActive = this.active;
    const endedPeerId = this.peerId;
    const endedRoomId = this.chatRoomId;
    const durationSec = this.getElapsedSec();

    this.active = false;
    this.pendingBotSpeaking = false;
    this.pttSpeaking = false;
    if (this.timerId) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.pttMuteTimer) {
      clearTimeout(this.pttMuteTimer);
      this.pttMuteTimer = null;
    }
    await this.stopTurnMicOnly();
    this.stopTurnPlayback();

    const room = this.room;
    this.room = null;
    if (room) {
      try {
        if (!silent && room.localParticipant) {
          const encoded = new TextEncoder().encode(JSON.stringify({ type: 'hangup' }));
          await room.localParticipant.publishData(encoded, { reliable: true, topic: 'call.control' });
        }
      } catch {}
      try { await room.disconnect(); } catch {}
    }
    this.clearAudioMount();

    this.peerId = null;
    this.startedAt = 0;
    this.thinkingSince = 0;

    if (wasActive) {
      this.deps.onCallSessionEvent && this.deps.onCallSessionEvent({
        type: 'end',
        peerId: endedPeerId,
        roomId: endedRoomId,
        durationSec,
      });
      this.deps.onStateChange && this.deps.onStateChange(this);
    }
  }

  renderTimers() {
    if (!this.active) return;
    const mmss = formatMmSs(this.getElapsedSec());
    const kt = document.getElementById('ktimer');
    if (kt) kt.textContent = mmss;
    if (this.state === 'thinking') {
      const ks = document.getElementById('kstate');
      if (ks) ks.textContent = `작업 중 · ${formatElapsedKo(this.getThinkingSec())}`;
    }
    const cb = document.getElementById('cbtxt');
    if (cb) {
      const label = (STATE_COPY[this.state]?.[0] || '').replace('…', '');
      cb.textContent = `📞 ${this.peerName} · ${label} · ${mmss}`;
    }
  }

  renderCaptions() {
    const el = document.getElementById('kcap');
    if (!el) return;
    if (!this.captions.length) {
      el.innerHTML = '<em>말씀하시면 실시간 자막이 여기에 표시됩니다. 저장이 확인된 말에만 ✓가 붙습니다.</em>';
      return;
    }
    el.innerHTML =
      this.captions
        .map((c) => {
          if (c.role === 'me') {
            const tag = c.interim
              ? ''
              : c.saved
                ? ' <em>✓ 대화에 저장됨</em>'
                : c.sending
                  ? ' <em>· 전송 중…</em>'
                  : c.failed
                    ? ' <em>· 전달 확인 안 됨</em>'
                    : '';
            return `<div class="k-cap-item"><small class="me">나</small><p class="${c.interim ? 'interim' : ''}">${escHtml(c.text)}${tag}</p></div>`;
          }
          if (c.role === 'bot') {
            return `<div class="k-cap-item"><small class="bot">${escHtml(this.peerName)}</small><p>${escHtml(c.text)}</p></div>`;
          }
          return `<div class="k-cap-item"><em>${escHtml(c.text)}</em></div>`;
        })
        .join('') +
      '<em>저장이 확인된 말에만 ✓가 붙습니다.</em>';
    el.scrollTop = el.scrollHeight;
  }

  render() {
    const panel = document.getElementById('call');
    if (!panel || !this.active) return;

    panel.dataset.state = this.state;
    panel.dataset.bad = ERROR_STATES.has(this.state) ? '1' : '0';

    const modeEl = document.getElementById('kmode');
    if (modeEl) {
      const isTurn = this.mode === 'turn';
      modeEl.textContent = isTurn ? '턴제' : 'LiveKit WebRTC';
      modeEl.classList.toggle('turn', isTurn);
    }

    const tmBtn = document.getElementById('kturnmode');
    if (tmBtn) {
      tmBtn.hidden = this.mode !== 'livekit';
      tmBtn.textContent = this.turnMode === 'ptt' ? '무전기' : '자동 감지';
    }

    const orb = document.getElementById('korb');
    if (orb) orb.textContent = this.shortName;

    const nameEl = document.getElementById('kname');
    if (nameEl) nameEl.textContent = this.peerName;

    const srvEl = document.getElementById('ksrv');
    if (srvEl) srvEl.textContent = this.serverName;

    const voiceEl = document.getElementById('kvoice');
    if (voiceEl) {
      if (this.voiceLabel) {
        voiceEl.hidden = false;
        voiceEl.textContent = `🎙 ${this.voiceLabel}`;
      } else {
        voiceEl.hidden = true;
      }
    }

    const copy = STATE_COPY[this.state] || STATE_COPY.listening;
    const stateEl = document.getElementById('kstate');
    if (stateEl) {
      stateEl.textContent =
        this.state === 'thinking'
          ? `작업 중 · ${formatElapsedKo(this.getThinkingSec())}`
          : copy[0];
    }

    const hintEl = document.getElementById('khint');
    if (hintEl) hintEl.textContent = this.customHint || copy[1];

    // D9: No '끊고 결과는 메시지로 받기' until verified; only D9-1 recovery buttons
    const actBtn = document.getElementById('kaction');
    if (actBtn) {
      if (copy[2]) {
        actBtn.hidden = false;
        actBtn.textContent = copy[2];
      } else {
        actBtn.hidden = true;
      }
    }

    // Turn / PTT speak button bar
    const turnBar = document.getElementById('kturnbar');
    const talkBtn = document.getElementById('ktalkbtn');
    const talkLbl = document.getElementById('ktalklbl');
    const talkCancel = document.getElementById('ktalkcancel');
    const showSpeakBar = this.mode === 'turn' || (this.mode === 'livekit' && this.turnMode === 'ptt');
    if (turnBar && talkBtn && talkLbl && talkCancel) {
      turnBar.hidden = !showSpeakBar || this.state === 'connecting';
      const isRec = this.mode === 'turn' ? this.turnRecording : this.pttSpeaking;
      talkBtn.classList.toggle('rec', isRec);
      talkLbl.textContent = isRec ? '말하기 마치고 전송' : '눌러서 말하기';
      talkCancel.hidden = !isRec;
    }

    // Bottom 4 control buttons (D9 state rules)
    const disableAudioCtls = this.state === 'connecting' || this.state === 'reconnecting';
    const kmute = document.getElementById('kmute');
    const kmutelbl = document.getElementById('kmutelbl');
    if (kmute) {
      kmute.disabled = disableAudioCtls || this.state === 'micdenied';
      kmute.setAttribute('aria-pressed', String(this.mode === 'turn' ? this.turnRecording : this.muted));
      if (kmutelbl) {
        kmutelbl.textContent = this.mode === 'turn' ? (this.turnRecording ? '전송' : '말하기') : (this.muted ? '음소거됨' : '음소거');
      }
    }
    const kspk = document.getElementById('kspk');
    if (kspk) {
      kspk.disabled = disableAudioCtls;
      kspk.setAttribute('aria-pressed', String(this.speakerOn));
    }
    const kbarge = document.getElementById('kbarge');
    if (kbarge) {
      // D9: 말 끊기 is enabled ONLY when speaking!
      kbarge.disabled = this.state !== 'speaking';
    }

    this.renderTimers();
    this.renderCaptions();
  }
}
