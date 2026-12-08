'use strict';

/* =========================================================
 * ねこ掛け合い動画メーカー
 *  - 写真ごとに「僕」「嫁」の声を録音
 *  - 録音中にブラウザの音声認識で字幕を自動入力（手で修正可）
 *  - 写真をゆっくりズームさせ、字幕つきの縦長動画（9:16）に書き出す
 * ========================================================= */

const W = 720;   // 出力動画の横幅
const H = 1280;  // 出力動画の縦幅（9:16）
const FPS = 30;
const LINE_GAP = 0.25;       // セリフとセリフの間（秒）
const SCENE_MIN = 2.0;       // 1枚の写真の最低表示時間（秒）
const SCENE_TAIL = 0.5;      // 最後のセリフのあとに残す時間（秒）
const FADE = 0.35;           // 写真の切り替えフェード（秒）

const speakers = [
  { id: 'me',   name: '僕',   color: '#2563eb', voice: true },
  { id: 'wife', name: '嫁',   color: '#db2777', voice: true },
  { id: 'cat',  name: 'ねこ', color: '#d97706', voice: false },
];

const state = {
  scenes: [],     // { id, img, url, lines: [{ id, speaker, buffer, text }] }
  bgmBuffer: null,
  busy: false,
};

let audioCtx = null;
let uid = 0;
const newId = () => ++uid;

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const g = canvas.getContext('2d');

/* ---------- 共通 ---------- */

function getAudioCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
  }
  return audioCtx;
}

function speakerOf(id) {
  return speakers.find((s) => s.id === id) || speakers[0];
}

function setStatus(msg) {
  $('status').textContent = msg || '';
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => reject(new Error('画像を読み込めませんでした'));
    img.src = url;
  });
}

function videoErrorText(err) {
  const code = err && err.code;
  if (code === 4) {
    return 'この動画の形式に、このブラウザが対応していないようです。\n' +
      'スマホのカメラ設定で「HEVC」「高効率動画」をオフにして撮った動画だと読み込めることが多いです。';
  }
  if (code === 3) return '動画のデータを読み取る途中でエラーになりました。';
  return '動画を開けませんでした。';
}

function isVideoFile(file) {
  return (file.type || '').startsWith('video/') ||
    /\.(mp4|m4v|mov|webm|3gp|3g2|mkv|avi)$/i.test(file.name || '');
}

function loadVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.preload = 'auto';
    v.loop = true;
    v.muted = true; // 読み込み中は消音（あとで戻す）
    let done = false;
    let fixingDuration = false;

    const ok = () => {
      if (done || fixingDuration) return;
      if (!isFinite(v.duration) || !(v.duration > 0)) return;
      if (v.readyState < 2) return; // まだ1コマ目が読めていない
      done = true;
      clearTimeout(nudgeTimer);
      clearTimeout(failTimer);
      v.pause();
      v.muted = false;
      resolve({ video: v, url });
    };
    const fail = (msg) => {
      if (done) return;
      done = true;
      clearTimeout(nudgeTimer);
      clearTimeout(failTimer);
      URL.revokeObjectURL(url);
      reject(new Error(msg));
    };

    v.addEventListener('loadedmetadata', () => {
      if (!isFinite(v.duration)) {
        // 長さが「不明」の動画は、いったん最後まで飛ばして長さを確定させる
        fixingDuration = true;
        v.currentTime = 1e7;
        return;
      }
      v.currentTime = Math.min(0.1, v.duration / 2);
    });
    v.addEventListener('durationchange', () => {
      if (fixingDuration && isFinite(v.duration)) {
        fixingDuration = false;
        v.currentTime = Math.min(0.1, v.duration / 2);
      }
    });
    v.addEventListener('loadeddata', ok);
    v.addEventListener('canplay', ok);
    v.addEventListener('seeked', ok);
    v.addEventListener('error', () => fail(videoErrorText(v.error)));

    // 機種によっては再生しないと1コマ目を読まないので、消音で少しだけ再生してみる
    const nudgeTimer = setTimeout(() => {
      if (done) return;
      const pr = v.play();
      if (pr && pr.then) pr.then(() => { v.pause(); ok(); }).catch(() => {});
    }, 2500);
    const failTimer = setTimeout(() => {
      if (v.readyState >= 1 && isFinite(v.duration) && v.duration > 0) {
        fixingDuration = false;
        done = true;
        clearTimeout(nudgeTimer);
        v.muted = false;
        resolve({ video: v, url });
      } else {
        fail('読み込みに時間がかかりすぎました（動画が大きすぎるか、形式に対応していない可能性があります）。');
      }
    }, 20000);

    v.src = url;
    v.load();
  });
}

function decodeAudio(arrayBuffer) {
  const ctx = getAudioCtx();
  return new Promise((resolve, reject) => {
    // 古いSafari向けにコールバック形式も使う
    const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
    if (p && p.then) p.then(resolve, reject);
  });
}

/* ---------- 無言カット ---------- */

function trimSilence(buffer) {
  const data = buffer.getChannelData(0);
  const sr = buffer.sampleRate;
  const win = Math.floor(sr * 0.02);
  const threshold = 0.02;
  const margin = Math.floor(sr * 0.1);

  const rmsAt = (start) => {
    let sum = 0;
    const end = Math.min(start + win, data.length);
    for (let i = start; i < end; i++) sum += data[i] * data[i];
    return Math.sqrt(sum / Math.max(1, end - start));
  };

  let first = -1;
  for (let i = 0; i < data.length; i += win) {
    if (rmsAt(i) > threshold) { first = i; break; }
  }
  if (first < 0) return buffer; // 全部無音ならそのまま

  let last = data.length;
  for (let i = data.length - win; i >= 0; i -= win) {
    if (rmsAt(i) > threshold) { last = i + win; break; }
  }

  const start = Math.max(0, first - margin);
  const end = Math.min(data.length, last + margin);
  if (end - start >= data.length - sr * 0.05) return buffer;

  const out = getAudioCtx().createBuffer(buffer.numberOfChannels, end - start, sr);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    out.copyToChannel
      ? out.copyToChannel(buffer.getChannelData(ch).subarray(start, end), ch)
      : out.getChannelData(ch).set(buffer.getChannelData(ch).subarray(start, end));
  }
  return out;
}

/* ---------- 録音 ---------- */

const recorder = {
  active: null, // { sceneId, speakerId, mediaRecorder, stream, chunks, recognition, text }
};

function pickAudioMime() {
  if (!window.MediaRecorder) return '';
  const list = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
  return list.find((m) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || '';
}

function startRecognition(rec) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || !$('autoCaption').checked) return null;
  try {
    const r = new SR();
    r.lang = 'ja-JP';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let text = '';
      for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
      rec.text = text;
      const live = document.querySelector('.live-caption');
      if (live) live.textContent = text || '（聞き取り中…）';
    };
    r.onerror = () => {};
    r.start();
    return r;
  } catch (_) {
    return null;
  }
}

async function startRecording(sceneId, speakerId) {
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    alert('このブラウザは録音に対応していません。Safari（iPhone）かChrome（Android）で開いてください。');
    return;
  }
  getAudioCtx().resume();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    alert('マイクが使えませんでした。ブラウザの設定でマイクを「許可」にしてください。');
    return;
  }
  const mime = pickAudioMime();
  const mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const rec = { sceneId, speakerId, mediaRecorder, stream, chunks: [], text: '', recognition: null };
  mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  mediaRecorder.start();
  rec.recognition = startRecognition(rec);
  recorder.active = rec;
  renderScenes();
}

function stopRecording() {
  const rec = recorder.active;
  if (!rec) return;
  recorder.active = null;

  const done = new Promise((resolve) => { rec.mediaRecorder.onstop = resolve; });
  rec.mediaRecorder.stop();
  if (rec.recognition) {
    // 最後の言葉を拾うため少し待ってから止める
    setTimeout(() => { try { rec.recognition.stop(); } catch (_) {} }, 300);
  }
  renderScenes();
  setStatus('録音を処理しています…');

  done.then(async () => {
    rec.stream.getTracks().forEach((t) => t.stop());
    await new Promise((r) => setTimeout(r, 500)); // 音声認識の最終結果を待つ
    try {
      const blob = new Blob(rec.chunks, { type: rec.mediaRecorder.mimeType || 'audio/webm' });
      let buffer = await decodeAudio(await blob.arrayBuffer());
      if ($('trimSilence').checked) buffer = trimSilence(buffer);
      const scene = state.scenes.find((s) => s.id === rec.sceneId);
      if (scene) {
        scene.lines.push({ id: newId(), speaker: rec.speakerId, buffer, text: rec.text.trim() });
      }
      setStatus(rec.text ? '' : '字幕が入らなかったときは、文字を手で入力してください');
    } catch (e) {
      console.error(e);
      setStatus('録音の読み込みに失敗しました。もう一度お試しください。');
    }
    renderScenes();
  });
}

function playLine(line) {
  if (!line.buffer) return;
  const ctx = getAudioCtx();
  ctx.resume();
  const src = ctx.createBufferSource();
  src.buffer = line.buffer;
  src.connect(ctx.destination);
  src.start();
}

/* ---------- 画面（シーン一覧） ---------- */

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    e.append(c.nodeType ? c : document.createTextNode(c));
  }
  return e;
}

function moveScene(index, dir) {
  const j = index + dir;
  if (j < 0 || j >= state.scenes.length) return;
  const [s] = state.scenes.splice(index, 1);
  state.scenes.splice(j, 0, s);
  renderScenes();
}

function renderScenes() {
  const box = $('scenes');
  box.innerHTML = '';
  $('emptyMsg').hidden = state.scenes.length > 0;

  state.scenes.forEach((scene, index) => {
    const lines = el('div', { class: 'lines' });
    scene.lines.forEach((line, li) => {
      const sp = speakerOf(line.speaker);
      lines.append(el('div', { class: 'line' }, [
        el('span', { class: 'chip', style: `background:${sp.color}` }, sp.name),
        el('input', {
          type: 'text',
          value: line.text,
          placeholder: '字幕を入力',
          oninput: (e) => { line.text = e.target.value; },
        }),
        line.buffer
          ? el('button', { class: 'icon-btn', 'aria-label': '再生', onclick: () => playLine(line) }, '🔊')
          : el('span'),
        el('button', {
          class: 'icon-btn',
          'aria-label': '削除',
          onclick: () => { scene.lines.splice(li, 1); renderScenes(); },
        }, '🗑'),
      ]));
    });

    const recButtons = el('div', { class: 'rec-buttons' });
    speakers.forEach((sp) => {
      const isRec = recorder.active && recorder.active.sceneId === scene.id && recorder.active.speakerId === sp.id;
      const otherRec = recorder.active && !isRec;
      const label = sp.voice ? (isRec ? `⏹ 停止` : `🎤 ${sp.name}`) : `💬 ${sp.name}`;
      recButtons.append(el('button', {
        class: 'rec-btn' + (isRec ? ' recording' : ''),
        style: `border-color:${sp.color};color:${sp.color};` + (isRec ? `background:${sp.color}` : ''),
        ...(otherRec || state.busy ? { disabled: '' } : {}),
        onclick: () => {
          if (!sp.voice) {
            scene.lines.push({ id: newId(), speaker: sp.id, buffer: null, text: '' });
            renderScenes();
            const inputs = box.querySelectorAll(`[data-scene="${scene.id}"] .line input`);
            if (inputs.length) inputs[inputs.length - 1].focus();
            return;
          }
          if (isRec) stopRecording();
          else startRecording(scene.id, sp.id);
        },
      }, label));
    });

    const isRecHere = recorder.active && recorder.active.sceneId === scene.id;

    box.append(el('div', { class: 'scene', 'data-scene': scene.id }, [
      el('div', { class: 'scene-head' }, [
        scene.kind === 'video'
          ? scene.media
          : el('img', { src: scene.url, alt: `写真${index + 1}` }),
        el('div', {}, [
          el('div', { class: 'scene-title' },
            scene.kind === 'video'
              ? `🎞 動画 ${index + 1}（全体 ${fmtTime(scene.media.duration)}）`
              : `📷 写真 ${index + 1}`),
          el('div', { class: 'scene-tools' }, [
            el('button', { class: 'small-btn', onclick: () => moveScene(index, -1) }, '⬆ 前へ'),
            el('button', { class: 'small-btn', onclick: () => moveScene(index, 1) }, '⬇ 後ろへ'),
            el('button', {
              class: 'small-btn danger',
              onclick: () => {
                if (!confirm('この写真（動画）と、入れた声を削除しますか？')) return;
                state.scenes.splice(index, 1);
                renderScenes();
              },
            }, '削除'),
          ]),
          scene.kind === 'video'
            ? el('label', { class: 'row volume' }, [
              '元の音',
              el('input', {
                type: 'range', min: '0', max: '1', step: '0.05', value: String(scene.volume),
                oninput: (e) => { scene.volume = parseFloat(e.target.value); },
              }),
            ])
            : null,
        ]),
      ]),
      scene.kind === 'video' ? trimPanel(scene) : null,
      lines,
      isRecHere ? el('p', { class: 'hint live-caption' }, recorder.active.text || '（録音中…話してください）') : null,
      recButtons,
    ]));
  });
}

/* ---------- 動画の切り取り ---------- */

const MIN_SEG = 0.5; // 切り取りの最短（秒）

function segLen(scene) {
  return Math.max(MIN_SEG, scene.trimEnd - scene.trimStart);
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

function seekPreview(scene, sec) {
  if (state.busy) return;
  const v = scene.media;
  v.pause();
  v.currentTime = sec;
}

function previewTrim(scene) {
  if (state.busy) return;
  const v = scene.media;
  getAudioCtx().resume();
  v.currentTime = scene.trimStart;
  v.play().catch(() => {});
  const check = () => {
    if (v.paused) return;
    if (v.currentTime >= scene.trimEnd) {
      v.pause();
      v.currentTime = scene.trimStart;
      return;
    }
    requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
}

function trimPanel(scene) {
  const dur = scene.media.duration;
  const label = el('div', { class: 'trim-label' });
  const update = () => {
    label.textContent = `使う部分：${fmtTime(scene.trimStart)} 〜 ${fmtTime(scene.trimEnd)}（${segLen(scene).toFixed(1)}秒）`;
  };
  const slider = (which) => el('input', {
    type: 'range', min: '0', max: String(dur), step: '0.1',
    value: String(which === 'start' ? scene.trimStart : scene.trimEnd),
    oninput: (e) => {
      const v = parseFloat(e.target.value);
      if (which === 'start') {
        scene.trimStart = Math.max(0, Math.min(v, scene.trimEnd - MIN_SEG));
        e.target.value = scene.trimStart;
        seekPreview(scene, scene.trimStart);
      } else {
        scene.trimEnd = Math.min(dur, Math.max(v, scene.trimStart + MIN_SEG));
        e.target.value = scene.trimEnd;
        seekPreview(scene, scene.trimEnd);
      }
      update();
    },
  });
  update();
  return el('div', { class: 'trim' }, [
    el('div', { class: 'trim-title' }, '✂️ 使う部分を選ぶ'),
    el('label', { class: 'trim-row' }, [el('span', {}, '開始'), slider('start')]),
    el('label', { class: 'trim-row' }, [el('span', {}, '終了'), slider('end')]),
    label,
    el('div', { class: 'scene-tools' }, [
      el('button', { class: 'small-btn', onclick: () => previewTrim(scene) }, '▶ この範囲を再生'),
      el('button', {
        class: 'small-btn',
        onclick: () => { scene.trimStart = 0; scene.trimEnd = dur; seekPreview(scene, 0); renderScenes(); },
      }, '全部使う'),
    ]),
  ]);
}

function renderSpeakerSettings() {
  const box = $('speakerSettings');
  box.innerHTML = '';
  speakers.forEach((sp) => {
    box.append(el('label', { class: 'row' }, [
      el('input', {
        type: 'color',
        value: sp.color,
        oninput: (e) => { sp.color = e.target.value; renderScenes(); drawFrame(0); },
      }),
      el('input', {
        type: 'text',
        value: sp.name,
        oninput: (e) => { sp.name = e.target.value || sp.name; renderScenes(); },
      }),
      sp.voice ? '（声あり）' : '（文字だけ）',
    ]));
  });
}

/* ---------- タイムライン ---------- */

function textDuration(text) {
  return Math.min(5, Math.max(1.6, (text || '').length * 0.15));
}

function buildTimeline() {
  let t = 0;
  const scenes = [];
  const items = [];
  for (const scene of state.scenes) {
    const start = t;
    for (const line of scene.lines) {
      const dur = line.buffer ? line.buffer.duration : textDuration(line.text);
      items.push({ scene, line, start: t, dur });
      t += dur + LINE_GAP;
    }
    const base = scene.kind === 'video' ? segLen(scene) : SCENE_MIN;
    t = Math.max(t - (scene.lines.length ? LINE_GAP : 0) + SCENE_TAIL, start + base);
    scenes.push({ scene, start, end: t });
  }
  return { scenes, items, total: t };
}

/* ---------- 描画 ---------- */

function drawCover(img, scale, panX, panY, alpha) {
  const iw = img.videoWidth || img.naturalWidth;
  const ih = img.videoHeight || img.naturalHeight;
  if (!iw || !ih) return;
  const ir = iw / ih;
  const cr = W / H;
  let dw, dh;
  if (ir > cr) { dh = H * scale; dw = dh * ir; } else { dw = W * scale; dh = dw / ir; }
  const x = (W - dw) / 2 + panX * (dw - W) / 2;
  const y = (H - dh) / 2 + panY * (dh - H) / 2;
  g.globalAlpha = alpha;
  g.drawImage(img, x, y, dw, dh);
  g.globalAlpha = 1;
}

function drawScene(entry, index, t, alpha) {
  if (entry.scene.kind === 'video') {
    drawCover(entry.scene.media, 1, 0, 0, alpha); // 動画はズームせずそのまま
    return;
  }
  const p = Math.min(1, Math.max(0, (t - entry.start) / (entry.end - entry.start)));
  const zoomIn = index % 2 === 0;
  const scale = zoomIn ? 1.0 + 0.12 * p : 1.12 - 0.12 * p;
  const panX = (index % 3 - 1) * 0.6 * (p - 0.5);
  drawCover(entry.scene.media, scale, panX, 0, alpha);
}

function wrapText(text, maxWidth) {
  const lines = [];
  let cur = '';
  for (const ch of text) {
    if (ch === '\n') { lines.push(cur); cur = ''; continue; }
    if (g.measureText(cur + ch).width > maxWidth && cur) {
      lines.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 4);
}

function roundRect(x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

const FONT = '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Noto Sans CJK JP", sans-serif';

function drawCaption(item) {
  const text = (item.line.text || '').trim();
  if (!text) return;
  const sp = speakerOf(item.line.speaker);
  const size = 46;
  g.font = `900 ${size}px ${FONT}`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const lines = wrapText(text, W * 0.84);
  const lineH = size * 1.35;
  const baseY = H * 0.74;
  const top = baseY - (lines.length * lineH) / 2;

  // 名前ラベル
  g.font = `800 28px ${FONT}`;
  const nameW = g.measureText(sp.name).width + 32;
  g.fillStyle = sp.color;
  roundRect(W / 2 - nameW / 2, top - 56, nameW, 44, 22);
  g.fill();
  g.fillStyle = '#fff';
  g.fillText(sp.name, W / 2, top - 34);

  // 本文（白文字＋話者の色のふち）
  g.font = `900 ${size}px ${FONT}`;
  g.lineJoin = 'round';
  lines.forEach((ln, i) => {
    const y = top + lineH * i + lineH / 2;
    g.strokeStyle = sp.color;
    g.lineWidth = 14;
    g.strokeText(ln, W / 2, y);
    g.fillStyle = '#fff';
    g.fillText(ln, W / 2, y);
  });
}

function drawFrame(t, timeline) {
  const tl = timeline || buildTimeline();
  g.fillStyle = '#111';
  g.fillRect(0, 0, W, H);

  if (!tl.scenes.length) {
    g.fillStyle = '#aaa';
    g.font = `700 36px ${FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('ここにプレビューが出ます', W / 2, H / 2);
    return;
  }

  let idx = tl.scenes.findIndex((s) => t >= s.start && t < s.end);
  if (idx < 0) idx = t < 0 ? 0 : tl.scenes.length - 1;
  const cur = tl.scenes[idx];
  drawScene(cur, idx, t, 1);

  // 次の写真へのフェード
  const next = tl.scenes[idx + 1];
  if (next && t > cur.end - FADE) {
    drawScene(next, idx + 1, t, (t - (cur.end - FADE)) / FADE);
  }

  const item = tl.items.find((it) => t >= it.start && t < it.start + it.dur + LINE_GAP);
  if (item) drawCaption(item);
}

/* ---------- 再生・書き出し ---------- */

function pickVideoMime() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  const list = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  return list.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

/* 動画の音を WebAudio に通す（1つの動画につき1回だけ作れる） */
function connectVideoAudio(scene, master) {
  const ctx = getAudioCtx();
  if (!scene.audioGain) {
    scene.audioGain = ctx.createGain();
    try {
      ctx.createMediaElementSource(scene.media).connect(scene.audioGain);
    } catch (e) {
      console.warn('動画の音を取り込めませんでした', e);
    }
  }
  scene.audioGain.disconnect();
  scene.audioGain.gain.value = scene.volume;
  scene.audioGain.connect(master);
}

function resetVideos() {
  for (const s of state.scenes) {
    if (s.kind !== 'video') continue;
    s.media.pause();
    s.media.currentTime = s.trimStart;
  }
}

function syncVideos(tl, t) {
  for (const e of tl.scenes) {
    if (e.scene.kind !== 'video') continue;
    const v = e.scene.media;
    const active = t >= e.start && t < e.end;
    if (active) {
      if (v.seeking) continue;
      const want = e.scene.trimStart + ((t - e.start) % segLen(e.scene));
      if (v.paused) {
        v.currentTime = want;
        v.play().catch(() => {});
      } else if (v.currentTime >= e.scene.trimEnd - 0.02 || Math.abs(v.currentTime - want) > 0.5) {
        v.currentTime = want; // 終わりに来たら開始に戻す／ずれが大きいときは合わせ直す
      }
    } else if (!v.paused) {
      v.pause();
    }
  }
}

let playing = null;

async function play({ record }) {
  if (state.busy) return null;
  if (recorder.active) stopRecording();
  const tl = buildTimeline();
  if (!tl.scenes.length) {
    alert('先に写真を追加してください。');
    return null;
  }

  const ctx = getAudioCtx();
  await ctx.resume();
  state.busy = true;
  renderScenes();
  $('previewBtn').disabled = true;
  $('exportBtn').disabled = true;

  let wakeLock = null;
  try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}

  const master = ctx.createGain();
  master.connect(ctx.destination);
  const dest = record ? ctx.createMediaStreamDestination() : null;
  if (dest) master.connect(dest);

  resetVideos();
  for (const e of tl.scenes) if (e.scene.kind === 'video') connectVideoAudio(e.scene, master);

  const lead = 0.4;
  const t0 = ctx.currentTime + lead;
  const sources = [];
  for (const it of tl.items) {
    if (!it.line.buffer) continue;
    const src = ctx.createBufferSource();
    src.buffer = it.line.buffer;
    src.connect(master);
    src.start(t0 + it.start);
    sources.push(src);
  }
  if (state.bgmBuffer) {
    const bg = ctx.createBufferSource();
    bg.buffer = state.bgmBuffer;
    bg.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = parseFloat($('bgmVolume').value);
    // 最後にフェードアウト
    gain.gain.setValueAtTime(gain.gain.value, t0 + Math.max(0, tl.total - 1));
    gain.gain.linearRampToValueAtTime(0, t0 + tl.total);
    bg.connect(gain).connect(master);
    bg.start(t0);
    bg.stop(t0 + tl.total + 0.1);
    sources.push(bg);
  }

  let mediaRecorder = null;
  const chunks = [];
  let mime = '';
  if (record) {
    drawFrame(0, tl);
    const vStream = canvas.captureStream ? canvas.captureStream(FPS) : null;
    if (!vStream || !window.MediaRecorder) {
      alert('このブラウザは動画の書き出しに対応していません。最新のSafariかChromeで開いてください。');
      sources.forEach((s) => { try { s.stop(); } catch (_) {} });
      finish();
      return null;
    }
    const stream = new MediaStream([...vStream.getVideoTracks(), ...dest.stream.getAudioTracks()]);
    mime = pickVideoMime();
    mediaRecorder = new MediaRecorder(stream, {
      ...(mime ? { mimeType: mime } : {}),
      videoBitsPerSecond: 5_000_000,
      audioBitsPerSecond: 128_000,
    });
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    mediaRecorder.start(1000);
  }

  function finish() {
    resetVideos();
    state.busy = false;
    playing = null;
    $('previewBtn').disabled = false;
    $('exportBtn').disabled = false;
    if (wakeLock) wakeLock.release().catch(() => {});
    renderScenes();
  }

  return new Promise((resolve) => {
    playing = { stop: () => { sources.forEach((s) => { try { s.stop(); } catch (_) {} }); } };
    const end = tl.total + 0.2;
    const tick = () => {
      const t = ctx.currentTime - t0;
      if (t >= 0) syncVideos(tl, t);
      drawFrame(Math.max(0, t), tl);
      if (record) setStatus(`書き出し中… ${Math.min(100, Math.floor((Math.max(0, t) / end) * 100))}%`);
      if (t < end) {
        requestAnimationFrame(tick);
        return;
      }
      if (!record) {
        setStatus('');
        finish();
        resolve(null);
        return;
      }
      mediaRecorder.onstop = () => {
        const type = (mediaRecorder.mimeType || mime || 'video/webm').split(';')[0];
        const blob = new Blob(chunks, { type });
        setStatus('できあがりました！');
        finish();
        resolve(blob);
      };
      mediaRecorder.stop();
    };
    requestAnimationFrame(tick);
  });
}

let lastBlobUrl = null;
let lastFile = null;

async function exportVideo() {
  const blob = await play({ record: true });
  if (!blob) return;
  const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
  const name = `neko-kakeai-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.${ext}`;
  if (lastBlobUrl) URL.revokeObjectURL(lastBlobUrl);
  lastBlobUrl = URL.createObjectURL(blob);
  lastFile = new File([blob], name, { type: blob.type });
  $('resultVideo').src = lastBlobUrl;
  $('downloadLink').href = lastBlobUrl;
  $('downloadLink').download = name;
  $('result').hidden = false;
  if (ext === 'webm') {
    setStatus('できあがりました！（webm形式のため、SNSによっては変換が必要な場合があります）');
  }
  $('result').scrollIntoView({ behavior: 'smooth' });
}

async function shareVideo() {
  if (!lastFile) return;
  if (navigator.canShare && navigator.canShare({ files: [lastFile] })) {
    try {
      await navigator.share({ files: [lastFile], title: 'ねこ掛け合い動画' });
    } catch (_) { /* キャンセル */ }
  } else {
    $('downloadLink').click();
  }
}

/* ---------- イベント ---------- */

$('photoInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  const problems = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const sizeMB = (file.size / 1024 / 1024).toFixed(1);
    try {
      if (isVideoFile(file)) {
        setStatus(`動画を読み込んでいます…（${i + 1}/${files.length}）`);
        const { video, url } = await loadVideo(file);
        video.className = 'thumb';
        const trimEnd = Math.min(video.duration, 60);
        state.scenes.push({
          id: newId(), kind: 'video', media: video, url, volume: 0.7, lines: [],
          trimStart: 0, trimEnd,
        });
        if (video.duration > 60) {
          problems.push(`「${file.name}」は長い動画なので、最初の60秒を選んでいます（「✂️ 使う部分を選ぶ」で変えられます）`);
        }
      } else {
        setStatus(`写真を読み込んでいます…（${i + 1}/${files.length}）`);
        const { img, url } = await loadImage(file);
        state.scenes.push({ id: newId(), kind: 'image', media: img, url, lines: [] });
      }
    } catch (err) {
      console.error(err);
      problems.push(
        `「${file.name}」を読み込めませんでした。\n${err.message}\n` +
        `（種類: ${file.type || '不明'} / 大きさ: ${sizeMB}MB）`,
      );
    }
    renderScenes();
  }
  setStatus('');
  if (problems.length) alert(problems.join('\n\n'));
  drawFrame(0);
});

$('bgmInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) { state.bgmBuffer = null; return; }
  try {
    state.bgmBuffer = await decodeAudio(await file.arrayBuffer());
    setStatus('BGMを読み込みました');
  } catch (_) {
    state.bgmBuffer = null;
    alert('この音声ファイルは読み込めませんでした（mp3 / m4a がおすすめです）');
  }
});

$('previewBtn').addEventListener('click', () => play({ record: false }));
$('exportBtn').addEventListener('click', exportVideo);
$('shareBtn').addEventListener('click', shareVideo);

window.addEventListener('beforeunload', (e) => {
  if (state.scenes.length) {
    e.preventDefault();
    e.returnValue = '';
  }
});

renderSpeakerSettings();
renderScenes();
drawFrame(0);

// テスト用に公開
window.__neko = { state, buildTimeline, drawFrame, play, trimSilence, getAudioCtx };
