export const STANDALONE_BRIDGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="color-scheme" content="dark" />
  <title>FillIt · File Bridge</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      padding: 24px 16px 48px;
      background: #0d1117;
      color: #f5f7fb;
      font-family: Inter, -apple-system, BlinkMacSystemFont, ui-sans-serif, system-ui, sans-serif;
    }
    .card {
      max-width: 480px;
      margin: 0 auto;
      padding: 24px;
      display: grid;
      gap: 16px;
      border: 1px solid #273142;
      border-radius: 22px;
      background: #151b25;
      box-shadow: 0 20px 60px rgba(0, 0, 0, .32);
    }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .eyebrow { margin: 0; color: #8b9cff; font-size: 11px; font-weight: 800; letter-spacing: .16em; }
    .badge { padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600; background: rgba(51,65,85,.45); color: #aeb8c9; }
    h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: -.03em; }
    .sub { margin: 0; color: #aeb8c9; font-size: 14px; line-height: 1.55; }
    .btn {
      display: grid;
      gap: 4px;
      padding: 15px 16px;
      border: 1px solid #324056;
      border-radius: 14px;
      background: #1b2330;
      text-align: center;
      cursor: pointer;
    }
    .btn.accent {
      border-color: #4c63dd;
      background: linear-gradient(145deg, #212c56, #19213e);
    }
    .btn.disabled { opacity: .6; pointer-events: none; }
    .btn small { color: #9aa6ba; font-size: 11px; }
    .btn.accent small { color: #b7c4ff; font-size: 12px; }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .toggle {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 14px; border-radius: 12px; background: #111620; border: 1px solid #253042;
      font-size: 13px; color: #c9d2e3; cursor: pointer;
    }
    .toggle small { display: block; color: #8a96ab; font-size: 11px; }
    .toggle input { width: 18px; height: 18px; }
    .queue { display: grid; gap: 8px; }
    .item {
      padding: 10px 12px; border-radius: 12px; background: #111620;
      border: 1px solid #263144; display: grid; gap: 6px;
    }
    .item.sent { border-color: #24583d; }
    .item.error { border-color: #6d2837; }
    .item-head { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
    .item-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .item-size { color: #8a96ab; flex-shrink: 0; }
    .bar { height: 5px; border-radius: 999px; background: #242e3f; overflow: hidden; }
    .bar > div { height: 100%; background: #6f85ff; transition: width 120ms linear; width: 0%; }
    input[type="file"] { display: none; }
  </style>
</head>
<body>
  <main class="card" id="app">
    <div class="top">
      <p class="eyebrow">FILLIT · FILE BRIDGE</p>
      <span class="badge" id="connBadge">Connecting…</span>
    </div>
    <div>
      <h1>Send photos &amp; files to laptop</h1>
      <p class="sub">Encrypted end-to-end on your phone before upload. You can send multiple files in this session.</p>
    </div>
    <label class="btn accent" id="btnCamera">
      <strong style="font-size:15px">Take Photo</strong>
      <small>Open camera for documents or IDs</small>
      <input id="inCamera" type="file" accept="image/*" capture="environment" />
    </label>
    <div class="row2">
      <label class="btn" id="btnPhotos">
        <strong style="font-size:14px">Choose Photos</strong>
        <small>Photo library</small>
        <input id="inPhotos" type="file" accept="image/*" multiple />
      </label>
      <label class="btn" id="btnFiles">
        <strong style="font-size:14px">Browse Files</strong>
        <small>PDF, docs, any file</small>
        <input id="inFiles" type="file" multiple />
      </label>
    </div>
    <label class="toggle">
      <span><strong>Optimize photos for speed</strong><small>Portrait-safe 2048px JPEG (off = original file)</small></span>
      <input id="optToggle" type="checkbox" checked />
    </label>
    <div class="queue" id="queue"></div>
  </main>

  <script>
  (function () {
    const CHUNK_SIZE = 192 * 1024;
    const enc = new TextEncoder();

    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('s') || '';
    const relayUrl = (params.get('r') || window.location.origin).replace(/\\/+$/, '');
    const keyBase64 = window.location.hash.startsWith('#k=') ? decodeURIComponent(window.location.hash.slice(3)) : '';

    const appEl = document.getElementById('app');
    if (!sessionId || !keyBase64) {
      appEl.innerHTML = '<h1>Invalid bridge link</h1><p class="sub">This QR link is missing its encrypted session key. Scan a fresh QR code from FillIt on your laptop.</p>';
      return;
    }

    function base64UrlToBytes(val) {
      const norm = val.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(norm.padEnd(Math.ceil(norm.length / 4) * 4, '='));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    function bytesToBase64(bytes) {
      let bin = '';
      for (let i = 0; i < bytes.byteLength; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    }

    function randomBytes(n) {
      const b = new Uint8Array(n);
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
      else for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
      return b;
    }

    function uuid() {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
      const b = randomBytes(16);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
    }

    // Pure-JS AES-256-GCM fallback for plain HTTP LAN URLs where crypto.subtle is unavailable
    const SBOX = new Uint8Array([
      0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
      0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
      0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
      0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
      0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
      0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
      0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
      0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
      0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
      0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
      0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
      0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
      0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
      0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
      0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
      0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
    ]);
    const RCON = [0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36];
    const xt = (a) => ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
    function expandKey(key) {
      const exp = new Uint8Array(240); exp.set(key);
      let gen = 32, r = 0; const t = new Uint8Array(4);
      while (gen < 240) {
        t[0]=exp[gen-4]; t[1]=exp[gen-3]; t[2]=exp[gen-2]; t[3]=exp[gen-1];
        if (gen % 32 === 0) { const x=t[0]; t[0]=SBOX[t[1]]^RCON[r++]; t[1]=SBOX[t[2]]; t[2]=SBOX[t[3]]; t[3]=SBOX[x]; }
        else if (gen % 32 === 16) { t[0]=SBOX[t[0]]; t[1]=SBOX[t[1]]; t[2]=SBOX[t[2]]; t[3]=SBOX[t[3]]; }
        for (let i=0;i<4;i++) { exp[gen]=exp[gen-32]^t[i]; gen++; }
      }
      return exp;
    }
    function aesBlock(inp, rk, out) {
      const s = new Uint8Array(16);
      for (let i=0;i<16;i++) s[i]=inp[i]^rk[i];
      for (let rd=1;rd<=14;rd++) {
        const b0=SBOX[s[0]],b1=SBOX[s[5]],b2=SBOX[s[10]],b3=SBOX[s[15]];
        const b4=SBOX[s[4]],b5=SBOX[s[9]],b6=SBOX[s[14]],b7=SBOX[s[3]];
        const b8=SBOX[s[8]],b9=SBOX[s[13]],b10=SBOX[s[2]],b11=SBOX[s[7]];
        const b12=SBOX[s[12]],b13=SBOX[s[1]],b14=SBOX[s[6]],b15=SBOX[s[11]];
        const o=rd*16;
        if (rd<14) {
          let t=b0^b1^b2^b3; s[0]=b0^t^xt(b0^b1)^rk[o]; s[1]=b1^t^xt(b1^b2)^rk[o+1]; s[2]=b2^t^xt(b2^b3)^rk[o+2]; s[3]=b3^t^xt(b3^b0)^rk[o+3];
          t=b4^b5^b6^b7; s[4]=b4^t^xt(b4^b5)^rk[o+4]; s[5]=b5^t^xt(b5^b6)^rk[o+5]; s[6]=b6^t^xt(b6^b7)^rk[o+6]; s[7]=b7^t^xt(b7^b4)^rk[o+7];
          t=b8^b9^b10^b11; s[8]=b8^t^xt(b8^b9)^rk[o+8]; s[9]=b9^t^xt(b9^b10)^rk[o+9]; s[10]=b10^t^xt(b10^b11)^rk[o+10]; s[11]=b11^t^xt(b11^b8)^rk[o+11];
          t=b12^b13^b14^b15; s[12]=b12^t^xt(b12^b13)^rk[o+12]; s[13]=b13^t^xt(b13^b14)^rk[o+13]; s[14]=b14^t^xt(b14^b15)^rk[o+14]; s[15]=b15^t^xt(b15^b12)^rk[o+15];
        } else {
          s[0]=b0^rk[o]; s[1]=b1^rk[o+1]; s[2]=b2^rk[o+2]; s[3]=b3^rk[o+3];
          s[4]=b4^rk[o+4]; s[5]=b5^rk[o+5]; s[6]=b6^rk[o+6]; s[7]=b7^rk[o+7];
          s[8]=b8^rk[o+8]; s[9]=b9^rk[o+9]; s[10]=b10^rk[o+10]; s[11]=b11^rk[o+11];
          s[12]=b12^rk[o+12]; s[13]=b13^rk[o+13]; s[14]=b14^rk[o+14]; s[15]=b15^rk[o+15];
        }
      }
      out.set(s);
    }
    function gfMul(x, y, out, z, v) {
      z.fill(0); v.set(y);
      for (let i=0;i<128;i++) {
        if ((x[i>>3]>>(7-(i&7)))&1) for (let j=0;j<16;j++) z[j]^=v[j];
        const lsb = v[15]&1;
        for (let j=15;j>0;j--) v[j]=(v[j]>>>1)|((v[j-1]&1)<<7);
        v[0]=v[0]>>>1; if (lsb) v[0]^=0xe1;
      }
      out.set(z);
    }
    function ghash(h, aad, ct) {
      const acc=new Uint8Array(16), blk=new Uint8Array(16), zs=new Uint8Array(16), vs=new Uint8Array(16);
      const feed=(d)=>{ for(let o=0;o<d.byteLength;o+=16){ const l=Math.min(16,d.byteLength-o); for(let i=0;i<16;i++) blk[i]=i<l?acc[i]^d[o+i]:acc[i]; gfMul(blk,h,acc,zs,vs); } };
      if (aad.byteLength) feed(aad); if (ct.byteLength) feed(ct);
      const lb=new Uint8Array(16), dv=new DataView(lb.buffer);
      dv.setBigUint64(0, BigInt(aad.byteLength)*8n, false);
      dv.setBigUint64(8, BigInt(ct.byteLength)*8n, false);
      for(let i=0;i<16;i++) blk[i]=acc[i]^lb[i];
      gfMul(blk,h,acc,zs,vs); return acc;
    }
    function inc32(c) { for(let i=15;i>=12;i--){ c[i]=(c[i]+1)&0xff; if(c[i]!==0) break; } }
    function gctr(rk, icb, inp) {
      const out=new Uint8Array(inp.byteLength), c=new Uint8Array(icb), ks=new Uint8Array(16);
      for(let o=0;o<inp.byteLength;o+=16){ aesBlock(c,rk,ks); const l=Math.min(16,inp.byteLength-o); for(let i=0;i<l;i++) out[o+i]=inp[o+i]^ks[i]; inc32(c); }
      return out;
    }
    let cachedPureKey = null, cachedRk = null, cachedH = null, subtleKeyPromise = null;
    function pureEncrypt(rawKey, iv, pt, aad) {
      if (cachedPureKey !== rawKey) {
        cachedPureKey = rawKey;
        cachedRk = expandKey(rawKey);
        cachedH = new Uint8Array(16);
        aesBlock(new Uint8Array(16), cachedRk, cachedH);
      }
      const j0=new Uint8Array(16); j0.set(iv,0); j0[15]=1;
      const cb=new Uint8Array(j0); inc32(cb);
      const ct=gctr(cachedRk,cb,pt), tag=gctr(cachedRk,j0,ghash(cachedH,aad,ct));
      const out=new Uint8Array(ct.byteLength+16); out.set(ct,0); out.set(tag,ct.byteLength); return out;
    }
    async function encryptAesGcm(rawKey, iv, pt, aad) {
      if (typeof crypto !== 'undefined' && crypto.subtle) {
        if (!subtleKeyPromise) subtleKeyPromise = crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
        const k = await subtleKeyPromise;
        const res = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, k, pt);
        return new Uint8Array(res);
      }
      return pureEncrypt(rawKey, iv, pt, aad);
    }

    const rawKey = base64UrlToBytes(keyBase64);
    const clientId = uuid();
    const badgeEl = document.getElementById('connBadge');
    const queueEl = document.getElementById('queue');
    const optToggle = document.getElementById('optToggle');
    const btns = [document.getElementById('btnCamera'), document.getElementById('btnPhotos'), document.getElementById('btnFiles')];

    let ws = null, useHttp = false, peerConnected = false, pollSeq = 0, reconnects = 0, pingTimer = null;
    const pendingAcks = new Map();

    function setBadge(state, peer) {
      peerConnected = peer;
      if (peer || state === 'connected') {
        badgeEl.textContent = 'Laptop connected · E2EE ready';
        badgeEl.style.color = '#73e6a1'; badgeEl.style.background = 'rgba(26,86,54,.45)';
      } else if (state === 'waiting') {
        badgeEl.textContent = 'Waiting for laptop…';
        badgeEl.style.color = '#facc15'; badgeEl.style.background = 'rgba(113,88,12,.4)';
      } else if (state === 'http') {
        badgeEl.textContent = 'HTTP relay fallback';
        badgeEl.style.color = '#93c5fd'; badgeEl.style.background = 'rgba(30,58,138,.45)';
      } else {
        badgeEl.textContent = 'Reconnecting…';
        badgeEl.style.color = '#fdba74'; badgeEl.style.background = 'rgba(124,45,18,.45)';
      }
    }

    function onControl(txt) {
      try {
        const m = JSON.parse(txt);
        if (m.type === 'peer_status' && m.role === 'receiver') {
          setBadge(m.connected ? 'connected' : (useHttp ? 'http' : 'waiting'), Boolean(m.connected));
        } else if (m.type === 'transfer_ack' && m.transferId) {
          const p = pendingAcks.get(m.transferId);
          if (p) {
            clearTimeout(p.t); pendingAcks.delete(m.transferId);
            if (m.status === 'error') p.rej(new Error(m.error || 'Laptop could not decrypt file.'));
            else p.res();
          }
        }
      } catch {}
    }

    function startHttp() {
      if (useHttp) return;
      useHttp = true;
      setBadge('http', peerConnected);
      fetch(relayUrl + '/api/bridge/' + encodeURIComponent(sessionId) + '/message?role=sender', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'hello', role: 'sender', clientId })
      }).catch(() => {});
      (async function poll() {
        try {
          const r = await fetch(relayUrl + '/api/bridge/' + encodeURIComponent(sessionId) + '/poll?role=sender&after=' + pollSeq + '&wait=8000');
          if (r.ok) {
            const d = await r.json();
            if (typeof d.nextSeq === 'number') pollSeq = d.nextSeq;
            if (typeof d.peerConnected === 'boolean') setBadge(d.peerConnected ? 'connected' : 'http', d.peerConnected);
            for (const item of (d.messages || [])) if (item.kind === 'text') onControl(item.payload);
          }
        } catch {}
        setTimeout(poll, 500);
      })();
    }

    function connectWs() {
      if (typeof WebSocket === 'undefined') return startHttp();
      const wsUrl = relayUrl.replace(/^https:/i,'wss:').replace(/^http:/i,'ws:') +
        '/api/bridge/' + encodeURIComponent(sessionId) + '/ws?role=sender&clientId=' + encodeURIComponent(clientId);
      let opened = false;
      ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      const to = setTimeout(() => { if (!opened) { try { ws.close(); } catch {} startHttp(); } }, 4500);
      ws.onopen = () => {
        if (useHttp) { try { ws.close(); } catch {} return; }
        opened = true; clearTimeout(to); reconnects = 0;
        ws.send(JSON.stringify({ type: 'hello', role: 'sender', clientId }));
        setBadge('waiting', peerConnected);
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping' })); }, 20000);
      };
      ws.onmessage = (ev) => { if (typeof ev.data === 'string') onControl(ev.data); };
      ws.onerror = () => { if (!opened) { clearTimeout(to); startHttp(); } };
      ws.onclose = () => {
        clearTimeout(to);
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        if (useHttp) return;
        reconnects++;
        if (reconnects >= 3) return startHttp();
        setBadge('reconnecting', false);
        setTimeout(connectWs, 1000 * reconnects);
      };
    }
    connectWs();

    function isImg(file) {
      if (file.type && file.type.startsWith('image/')) return true;
      return /\\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name);
    }
    function fmtBytes(b) {
      return b < 1024 ? b + ' B' : b < 1048576 ? Math.max(1, Math.round(b/1024)) + ' KB' : (b/1048576).toFixed(1) + ' MB';
    }
    async function optimize(file) {
      if (!isImg(file) || file.type === 'image/svg+xml' || file.type === 'image/gif') return file;
      let bm;
      try { bm = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
      catch { try { bm = await createImageBitmap(file); } catch { return file; } }
      try {
        const scale = Math.min(1, 2048 / Math.max(bm.width, bm.height));
        if (scale === 1 && file.size < 2.5 * 1024 * 1024 && (file.type === 'image/jpeg' || file.type === 'image/png')) return file;
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(bm.width * scale));
        c.height = Math.max(1, Math.round(bm.height * scale));
        const ctx = c.getContext('2d');
        if (!ctx) return file;
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(bm, 0, 0, c.width, c.height);
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
        if (!blob || (blob.size >= file.size && (file.type === 'image/jpeg' || file.type === 'image/png'))) return file;
        const name = file.name.includes('.') ? file.name.replace(/\\.[^.]+$/, '.jpg') : (file.name || 'photo') + '.jpg';
        return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified || Date.now() });
      } finally { bm.close(); }
    }

    async function sendControl(obj) {
      if (!useHttp && ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify(obj)); return; } catch {}
      }
      const r = await fetch(relayUrl + '/api/bridge/' + encodeURIComponent(sessionId) + '/message?role=sender', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj)
      });
      if (!r.ok) throw new Error('Relay error ' + r.status);
    }
    async function sendBinary(u8) {
      if (!useHttp && ws && ws.readyState === 1) {
        while (ws.bufferedAmount > 2 * 1048576) await new Promise((r) => setTimeout(r, 25));
        if (ws.readyState === 1) {
          try { ws.send(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)); return; } catch {}
        }
      }
      const r = await fetch(relayUrl + '/api/bridge/' + encodeURIComponent(sessionId) + '/chunk?role=sender', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: u8
      });
      if (!r.ok) throw new Error('Chunk upload failed ' + r.status);
    }

    async function sendFile(file, ui) {
      const tid = uuid();
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
      const manifest = {
        transferId: tid, name: file.name || ('file-' + Date.now()),
        mimeType: file.type || 'application/octet-stream', size: file.size,
        lastModified: file.lastModified || Date.now(), totalChunks, chunkSize: CHUNK_SIZE
      };
      const mIv = randomBytes(12);
      const mCt = await encryptAesGcm(rawKey, mIv, enc.encode(JSON.stringify(manifest)), enc.encode('manifest:' + tid));
      const mAll = new Uint8Array(12 + mCt.byteLength); mAll.set(mIv, 0); mAll.set(mCt, 12);
      let ackTimer = null;
      const ackP = new Promise((res, rej) => {
        ackTimer = setTimeout(() => { pendingAcks.delete(tid); rej(new Error('Laptop did not confirm receipt in time.')); }, 300000);
        pendingAcks.set(tid, { res, rej, t: ackTimer });
      });
      try {
        await sendControl({ type: 'transfer_manifest', transferId: tid, encryptedB64: bytesToBase64(mAll) });
        const tidBytes = enc.encode(tid);
        for (let i = 0; i < totalChunks; i++) {
          const start = i * CHUNK_SIZE, end = Math.min(file.size, start + CHUNK_SIZE);
          const slice = file.size === 0 ? new Uint8Array(0) : new Uint8Array(await file.slice(start, end).arrayBuffer());
          const iv = randomBytes(12);
          const ct = await encryptAesGcm(rawKey, iv, slice, enc.encode('chunk:' + tid + ':' + i + ':' + totalChunks));
          const frame = new Uint8Array(48 + 12 + ct.byteLength);
          frame[0]=0x46; frame[1]=0x4c; frame[2]=0x43; frame[3]=0x31;
          frame.set(tidBytes, 4);
          const dv = new DataView(frame.buffer);
          dv.setUint32(40, i, false); dv.setUint32(44, totalChunks, false);
          frame.set(iv, 48); frame.set(ct, 60);
          await sendBinary(frame);
          const pct = Math.round(((i + 1) / totalChunks) * 95);
          ui.bar.style.width = pct + '%';
          ui.status.textContent = 'Encrypting & sending ' + pct + '%';
        }
        const pending = pendingAcks.get(tid);
        if (pending) {
          if (ackTimer) clearTimeout(ackTimer);
          pending.t = setTimeout(() => { pendingAcks.delete(tid); pending.rej(new Error('Laptop did not confirm receipt in time.')); }, 25000);
        }
        await ackP;
        ui.bar.style.width = '100%';
      } catch (err) {
        const pending = pendingAcks.get(tid);
        if (pending) { clearTimeout(pending.t); pendingAcks.delete(tid); }
        throw err;
      }
    }

    async function handleFiles(fileList, input) {
      if (!fileList || !fileList.length) return;
      const files = Array.from(fileList);
      input.value = '';
      btns.forEach((b) => b.classList.add('disabled'));
      try {
        for (const f of files) {
          const el = document.createElement('div');
          el.className = 'item';
          el.innerHTML = '<div class="item-head"><span class="item-name"></span><span class="item-size"></span></div><div class="bar"><div></div></div><small style="color:#9fb0ff;font-size:11px"></small>';
          const nameEl = el.querySelector('.item-name');
          const sizeEl = el.querySelector('.item-size');
          const bar = el.querySelector('.bar > div');
          const status = el.querySelector('small');
          nameEl.textContent = f.name || 'file';
          sizeEl.textContent = fmtBytes(f.size);
          status.textContent = optToggle.checked && isImg(f) ? 'Preparing photo…' : 'Starting…';
          queueEl.prepend(el);
          try {
            const prepared = optToggle.checked && isImg(f) ? await optimize(f) : f;
            nameEl.textContent = prepared.name;
            sizeEl.textContent = fmtBytes(prepared.size);
            await sendFile(prepared, { bar, status });
            el.classList.add('sent');
            status.style.color = '#73e6a1';
            status.textContent = '✓ Delivered to laptop';
          } catch (err) {
            el.classList.add('error');
            status.style.color = '#fca5a5';
            status.textContent = err && err.message ? err.message : 'Transfer failed.';
          }
        }
      } finally {
        btns.forEach((b) => b.classList.remove('disabled'));
      }
    }

    document.getElementById('inCamera').addEventListener('change', (e) => handleFiles(e.target.files, e.target));
    document.getElementById('inPhotos').addEventListener('change', (e) => handleFiles(e.target.files, e.target));
    document.getElementById('inFiles').addEventListener('change', (e) => handleFiles(e.target.files, e.target));
  })();
  </script>
</body>
</html>`;
