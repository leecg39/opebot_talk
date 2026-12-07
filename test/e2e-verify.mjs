#!/usr/bin/env node
// End-to-end verification harness for 오픈봇 Talk against unmodified peers-bridge v0.5.1 hub.
// Usage:
//   node test/e2e-verify.mjs           -> runs automated API/protocol checks & exits
//   node test/e2e-verify.mjs --serve   -> runs checks & keeps hub+proxy alive for browser QA

import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_HUB_DIR = process.env.PEERS_BRIDGE_DIR || '/tmp/pb-read/peers-bridge';
const PROXY_PATH = path.resolve(__dirname, '../proxy/server.mjs');
const HUB_PORT = Number(process.env.TEST_HUB_PORT || 7921);
const PROXY_PORT = Number(process.env.TEST_PROXY_PORT || 7925);
const HUB_TOKEN = process.env.TEST_HUB_TOKEN || 'e2e-verify-token-openbot-talk';
const KEEP_ALIVE = process.argv.includes('--serve');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-talk-e2e-'));
const DB_PATH = path.join(TMP_DIR, 'peers.sqlite');

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

async function waitForHttp(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok || r.status === 401) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function hubReq(base, p, opts = {}) {
  const headers = {
    Authorization: 'Bearer ' + HUB_TOKEN,
    Origin: base,
    ...(opts.headers || {}),
  };
  if (opts.body && typeof opts.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(base + p, { ...opts, headers });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, ok: resp.ok, json, text, headers: resp.headers };
}

const children = [];
function cleanup() {
  for (const c of children) {
    try { c.kill('SIGTERM'); } catch {}
  }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
}

process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });

async function main() {
  // Criterion #11: verify peers-bridge v0.5.1 is completely unmodified
  const gitStatus = execSync(`git -C ${JSON.stringify(REPO_HUB_DIR)} status --porcelain`).toString().trim();
  assert(gitStatus === '', `peers-bridge repo has local modifications:\n${gitStatus}`);
  console.log('✓ [C11] peers-bridge v0.5.1 unmodified (git status clean)');

  // 1. Start unmodified peers-bridge v0.5.1 hub
  const hub = spawn('bun', [path.join(REPO_HUB_DIR, 'broker.remote-hub.ts')], {
    cwd: REPO_HUB_DIR,
    env: {
      ...process.env,
      CLAUDE_PEERS_PORT: String(HUB_PORT),
      CLAUDE_PEERS_HOST: '127.0.0.1',
      CLAUDE_PEERS_DB: DB_PATH,
      CLAUDE_PEERS_HUB_TOKEN: HUB_TOKEN,
      CLAUDE_PEERS_ALLOW_SELF_UPDATE: '0',
      CLAUDE_PEERS_STALE_TIMEOUT_MS: KEEP_ALIVE ? '60000' : '4000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(hub);
  hub.stderr.on('data', (d) => {
    if (process.env.DEBUG_HUB) process.stderr.write('[hub] ' + d);
  });

  await waitForHttp(`http://127.0.0.1:${HUB_PORT}/health`);
  console.log(`✓ Hub v0.5.1 started on :${HUB_PORT}`);

  // 2. Start our same-origin proxy
  const proxy = spawn('node', [PROXY_PATH], {
    env: {
      ...process.env,
      TALK_PROXY_PORT: String(PROXY_PORT),
      TALK_PROXY_HOST: '127.0.0.1',
      HUB_URL: `http://127.0.0.1:${HUB_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(proxy);
  const PROXY_BASE = `http://127.0.0.1:${PROXY_PORT}`;
  await waitForHttp(`${PROXY_BASE}/talk/`);
  console.log(`✓ Same-origin proxy started on ${PROXY_BASE}/talk/`);

  // 3. Verify Auth 401 without token & 200 with token
  const unauth = await fetch(`${PROXY_BASE}/api/peers`);
  assert(unauth.status === 401, `Expected 401 without token, got ${unauth.status}`);
  console.log('✓ [P0-3] /api/peers returns 401 without token');

  const talkHtml = await fetch(`${PROXY_BASE}/talk/`);
  assert(talkHtml.status === 200 && (await talkHtml.text()).includes('오픈봇 Talk'), '/talk/ failed to serve index.html');
  console.log('✓ [D1] /talk/ serves messenger app on same origin');

  // 4. Register human peer + 3 server hosts + bots (including duplicate name "안나" on Mac & VPS!)
  const humanRes = await hubReq(PROXY_BASE, '/api/peers', {
    method: 'POST',
    body: JSON.stringify({ alias: '나 CEO', role: 'human', summary: 'Human operator' }),
  });
  assert(humanRes.ok, `Create human failed: ${humanRes.text}`);
  const humanId = humanRes.json.id;

  let fakePid = 41000;
  const regHost = async (alias, agents) => {
    const r = await hubReq(PROXY_BASE, '/register', {
      method: 'POST',
      body: JSON.stringify({
        logical_name: alias,
        pid: ++fakePid,
        kind: 'openbot-host',
        role: 'openbot-host',
        cwd: '/srv/' + alias,
        summary: alias,
        agents,
      }),
    });
    assert(r.ok, `Register host ${alias} failed: ${r.text}`);
    return r.json.id;
  };

  const macHostId = await regHost('Mac 사무실', [
    { id: 'mac-anna', name: '안나', role: 'openbot' },
    { id: 'mac-claude', name: 'Claude', role: 'openbot' },
    { id: 'mac-gemini', name: 'Gemini', role: 'openbot' },
  ]);
  const vpsHostId = await regHost('VPS Hostinger', [
    { id: 'vps-anna', name: '안나', role: 'openbot' },
    { id: 'vps-ops', name: 'VPS 운영봇', role: 'openbot' },
    { id: 'vps-hermes', name: 'Hermes', role: 'openbot' },
  ]);
  const winHostId = await regHost('Windows 집', [
    { id: 'win-bot', name: '윈도봇', role: 'openbot' },
  ]);

  const regBot = async (alias, hostId, agentId, voiceLabel) => {
    const r = await hubReq(PROXY_BASE, '/api/peers', {
      method: 'POST',
      body: JSON.stringify({
        alias,
        kind: 'openbot',
        host_id: hostId,
        agent_id: agentId,
        voice_label: voiceLabel,
      }),
    });
    assert(r.ok, `Create bot ${alias} failed: ${r.text}`);
    // Ensure alias_custom=0 so display_name uses host_agents.name (enabling same display_name "안나" across servers!)
    return r.json.id;
  };

  const macAnnaId = await regBot('mac-anna', macHostId, 'mac-anna', 'Antoni · 또렷한 남성');
  const macClaudeId = await regBot('mac-claude', macHostId, 'mac-claude', 'Rachel · 차분한 여성');
  const macGeminiId = await regBot('mac-gemini', macHostId, 'mac-gemini', 'Adam · 깊은 남성');
  const vpsAnnaId = await regBot('vps-anna', vpsHostId, 'vps-anna', 'Bella · 부드러운 여성');
  const vpsOpsId = await regBot('vps-ops', vpsHostId, 'vps-ops', 'Antoni · 또렷한 남성');
  const vpsHermesId = await regBot('vps-hermes', vpsHostId, 'vps-hermes', '');
  const winBotId = await regBot('win-bot', winHostId, 'win-bot', '');

  // Keep Mac & VPS hosts/bots online; unregister Windows host so Windows section is offline
  for (const id of [macHostId, macAnnaId, macClaudeId, macGeminiId, vpsHostId, vpsAnnaId, vpsOpsId, vpsHermesId]) {
    await hubReq(PROXY_BASE, '/heartbeat', { method: 'POST', body: JSON.stringify({ id }) });
  }
  await hubReq(PROXY_BASE, '/unregister', { method: 'POST', body: JSON.stringify({ id: winHostId }) });
  await hubReq(PROXY_BASE, '/unregister', { method: 'POST', body: JSON.stringify({ id: winBotId }) });

  // Set realistic work/waiting activities
  await hubReq(PROXY_BASE, '/activity', {
    method: 'POST',
    body: JSON.stringify({ id: macClaudeId, activity: 'waiting', activity_detail: '승인/입력 대기: VPS 컨테이너 재시작 허용 필요' }),
  });
  await hubReq(PROXY_BASE, '/activity', {
    method: 'POST',
    body: JSON.stringify({ id: vpsOpsId, activity: 'working', activity_detail: '디스크 사용량 및 컨테이너 상태 점검 중' }),
  });
  await hubReq(PROXY_BASE, '/activity', {
    method: 'POST',
    body: JSON.stringify({ id: vpsHermesId, activity: 'waiting', activity_detail: 'API 인증 실패 (HTTP 401)' }),
  });

  // Upload an HTML attachment for sandboxed preview verification
  const fd = new FormData();
  const sampleHtml = '<!doctype html><html><body style="font-family:sans-serif;padding:20px"><h2>Just Do Rust 검수 리포트</h2><p>외부 의존 0 · 정상 렌더링 확인</p><script>window.__sandboxTest = document.domain || "isolated";</script></body></html>';
  fd.append('file', new Blob([sampleHtml], { type: 'text/html' }), 'just-do-rust-series.html');
  fd.append('from_id', macAnnaId);
  const upRes = await fetch(`${PROXY_BASE}/api/attachments`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + HUB_TOKEN, Origin: PROXY_BASE },
    body: fd,
  });
  assert(upRes.ok, `Attachment upload failed: ${upRes.status}`);
  const attRef = await upRes.json();

  // Seed conversations:
  // 1) Mac 안나 1:1 with long (>15 lines) markdown + table + HTML attachment
  const q1 = await hubReq(PROXY_BASE, '/api/messages', {
    method: 'POST',
    body: JSON.stringify({ from_id: humanId, to_id: macAnnaId, room_id: 'direct:' + macAnnaId, text: '어제 만든 교육 자료 검수 끝났어?' }),
  });
  assert(q1.ok, `Send message failed: ${q1.text}`);
  await hubReq(PROXY_BASE, '/mark-message-delivered', { method: 'POST', body: JSON.stringify({ id: q1.json.id }) });

  const longReply = [
    '검수까지 끝냈습니다.',
    '',
    '**《Just Do Rust》 5편 교육 시리즈 — 완성**',
    '- 소스: WikiDocs 《Just Do Rust》',
    '- 65장 (1편 14 / 2편 13 / 3편 13 / 4편 12 / 5편 13)',
    '- 외부 의존 0 — 파일 하나로 오프라인에서도 열립니다',
    '',
    '| 편 | 장 수 | 확인 |',
    '| :--- | :--- | :--- |',
    '| 1편 | 14 | 정상 |',
    '| 2편 | 13 | 정상 |',
    '| 3편 | 13 | 정상 |',
    '| 4편 | 12 | 정상 |',
    '| 5편 | 13 | 정상 |',
    '',
    '```bash',
    'open just-do-rust-series.html',
    '```',
    '',
    '추가 점검 항목:',
    '1. 깨진 이미지 0건',
    '2. 콘솔 에러 0건',
    '3. 진도 저장 동작 확인',
    '4. 모바일 390px 가로 스크롤 없음 확인',
    '5. 다크 모드 가독성 확인',
    '',
    '바로 열어보시면 됩니다!',
  ].join('\n');

  await hubReq(PROXY_BASE, '/send-message', {
    method: 'POST',
    body: JSON.stringify({
      from_id: macAnnaId,
      to_id: humanId,
      room_id: 'direct:' + macAnnaId,
      text: longReply,
      attachments: [attRef.id],
    }),
  });

  // 2) VPS 안나 1:1 (same display_name "안나" on different server!)
  await hubReq(PROXY_BASE, '/send-message', {
    method: 'POST',
    body: JSON.stringify({
      from_id: vpsAnnaId,
      to_id: humanId,
      room_id: 'direct:' + vpsAnnaId,
      text: '안녕하세요, VPS 서버의 안나입니다. 호스팅어 노드 정상 가동 중입니다.',
    }),
  });

  // 3) Offline Windows bot queued message (for Criterion #2)
  const qWin = await hubReq(PROXY_BASE, '/api/messages', {
    method: 'POST',
    body: JSON.stringify({ from_id: humanId, to_id: winBotId, room_id: 'direct:' + winBotId, text: '윈도우 업데이트 상태 알려줘' }),
  });
  assert(qWin.ok, `Send queued msg failed: ${qWin.text}`);

  // 4) Group room with BOTH same-name 안나 bots + VPS 운영봇 (Criterion #9 & P2-2)
  const grpRes = await hubReq(PROXY_BASE, '/api/rooms', {
    method: 'POST',
    body: JSON.stringify({ name: '배포 점검', members: [macAnnaId, vpsAnnaId, vpsOpsId], bot_relay: false }),
  });
  assert(grpRes.ok, `Create group failed: ${grpRes.text}`);
  const grpId = grpRes.json.id;

  await hubReq(PROXY_BASE, '/api/messages', {
    method: 'POST',
    body: JSON.stringify({ from_id: humanId, to_ids: [macAnnaId, vpsAnnaId, vpsOpsId], room_id: grpId, text: '배포 전에 각자 서버 상태 한 줄씩 보고해줘' }),
  });
  await hubReq(PROXY_BASE, '/send-message', {
    method: 'POST',
    body: JSON.stringify({ from_id: macAnnaId, to_id: humanId, room_id: grpId, text: 'Mac 사무실 브리지 온라인입니다.' }),
  });
  await hubReq(PROXY_BASE, '/send-message', {
    method: 'POST',
    body: JSON.stringify({ from_id: vpsAnnaId, to_id: humanId, room_id: grpId, text: 'VPS Hostinger 노드 리소스 여유 7GB입니다.' }),
  });

  // 5. Verify snapshot invariants
  const snapRes = await hubReq(PROXY_BASE, '/api/snapshot');
  assert(snapRes.ok, 'Snapshot failed');
  const peers = snapRes.json.peers;
  const annas = peers.filter((p) => p.display_name === '안나');
  assert(annas.length === 2, `Expected 2 same-name '안나' peers, got ${annas.length}`);
  assert(annas[0].host_id !== annas[1].host_id, 'Same-name bots must belong to distinct hosts');
  console.log('✓ [C1, C9] Multi-server hosts & duplicate-name bots ("안나" on Mac + VPS) verified');

  if (!KEEP_ALIVE) {
    // Test Criterion #2: cancel queued message on offline bot
    const cancelRes = await hubReq(PROXY_BASE, `/api/messages/${qWin.json.id}`, { method: 'DELETE' });
    assert(cancelRes.ok, `Cancel queued message failed: ${cancelRes.text}`);
    const snapAfterCancel = await hubReq(PROXY_BASE, '/api/snapshot');
    const winPeerAfter = snapAfterCancel.json.peers.find((p) => p.id === winBotId);
    assert(winPeerAfter.undelivered_count === 0, `Expected undelivered_count=0 after cancel, got ${winPeerAfter.undelivered_count}`);
    console.log('✓ [C2] Queued message cancel removes message from hub queue');

    // Test Interrupt on working peer
    const intRes = await hubReq(PROXY_BASE, `/api/peers/${vpsOpsId}/interrupt`, { method: 'POST', body: JSON.stringify({}) });
    assert(intRes.ok, `Interrupt failed: ${intRes.text}`);
    const snapAfterInt = await hubReq(PROXY_BASE, '/api/snapshot');
    const opsAfter = snapAfterInt.json.peers.find((p) => p.id === vpsOpsId);
    assert(opsAfter.activity === 'idle', `Expected activity=idle after interrupt, got ${opsAfter.activity}`);
    console.log('✓ [D5] Peer interrupt transitions working -> idle');

    // Test Criterion #1: host goes offline after stale timeout (4s) while Mac stays online
    const keepMac = setInterval(() => {
      void hubReq(PROXY_BASE, '/heartbeat', { method: 'POST', body: JSON.stringify({ id: macHostId }) });
    }, 1000);
    await new Promise((r) => setTimeout(r, 4600));
    clearInterval(keepMac);
    const snapStale = await hubReq(PROXY_BASE, '/api/snapshot');
    const macH = snapStale.json.peers.find((p) => p.id === macHostId);
    const vpsH = snapStale.json.peers.find((p) => p.id === vpsHostId);
    assert(macH.status === 'online' && vpsH.status === 'offline', `Expected Mac online & VPS offline, got Mac=${macH.status}, VPS=${vpsH.status}`);
    console.log('✓ [C1] Stopping one bridge marks only that server section offline after heartbeat timeout');

    cleanup();
    console.log('\nALL AUTOMATED HUB+PROXY E2E CHECKS PASSED!');
    return;
  }

  // Keep heartbeats alive for Mac & VPS while browser QA runs
  setInterval(() => {
    for (const id of [macHostId, macAnnaId, macClaudeId, macGeminiId, vpsHostId, vpsAnnaId, vpsOpsId, vpsHermesId]) {
      void hubReq(PROXY_BASE, '/heartbeat', { method: 'POST', body: JSON.stringify({ id }) }).catch(() => {});
    }
  }, 15000);

  console.log(JSON.stringify({
    ready: true,
    url: `${PROXY_BASE}/talk/`,
    token: HUB_TOKEN,
    ids: { humanId, macHostId, vpsHostId, winHostId, macAnnaId, vpsAnnaId, macClaudeId, vpsOpsId, vpsHermesId, winBotId, grpId, queuedWinMsgId: qWin.json.id },
  }));
}

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
