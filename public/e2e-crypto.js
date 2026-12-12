/* e2e-crypto.js — 端到端加密格式（v1.3.0，借 Parcel 的浏览器端加密思路，代码自研）
 * 信任边界：每文件一把随机 AES-256-GCM 密钥，只出现在分享链接的 #k= 片段里
 * （浏览器不会把 # 后面的内容发给服务器），服务端只见密文、密文大小与加密的
 * 元数据串；原文件名/原类型/明文大小/baseNonce 全在 enc_meta 密文里。
 * 丢了完整链接（含 # 后面那截）= 文件不可恢复，服务端也找不回；撤销/删除
 * 召不回已经发出去的链接与已下载的副本。
 * 格式：明文按 16 MiB 分块逐块 AES-GCM 加密（每块 +16 字节认证标签），
 * nonce = baseNonce(8 随机字节) || 块序号(uint32)，AAD 绑定块序号防调序；
 * 密文块与分片上传的分片一一对齐，断点续传时缺哪片重加密哪片、结果一致。 */
(function (global) {
  'use strict';
  var CHUNK_BYTES = 16 * 1024 * 1024;
  var TAG_BYTES = 16;

  function b64urlEnc(buf) {
    var u = new Uint8Array(buf), t = '';
    for (var i = 0; i < u.length; i += 8192) t += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    return btoa(t).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDec(str) {
    var s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); });
  }
  function chunkCount(plainSize) { return Math.max(1, Math.ceil(plainSize / CHUNK_BYTES)); }
  function cipherSize(plainSize) { return plainSize + chunkCount(plainSize) * TAG_BYTES; }
  function nonceFor(baseNonce, index) {
    var nonce = new Uint8Array(12);
    nonce.set(baseNonce.subarray(0, 8), 0);
    new DataView(nonce.buffer).setUint32(8, index, false);
    return nonce;
  }
  function aadFor(index) { return new TextEncoder().encode('ymtf-e2e-chunk:' + index); }

  async function generateKey() {
    var raw = crypto.getRandomValues(new Uint8Array(32));
    var key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { key: key, rawB64: b64urlEnc(raw.buffer) };
  }
  async function importKey(rawB64) {
    var raw = b64urlDec(rawB64);
    if (raw.length !== 32) throw new Error('链接里的密钥不完整');
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
  async function encryptMeta(key, meta) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var plain = new TextEncoder().encode(JSON.stringify({
      v: 1, name: meta.name, mime: meta.mime, size: meta.size,
      chunk: CHUNK_BYTES, nonce: b64urlEnc(Uint8Array.from(meta.baseNonce).buffer),
    }));
    var ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv, additionalData: new TextEncoder().encode('ymtf-e2e-meta-v1') }, key, plain);
    var out = new Uint8Array(12 + ct.byteLength);
    out.set(iv, 0); out.set(new Uint8Array(ct), 12);
    return 'e2e1:' + b64urlEnc(out.buffer);
  }
  async function decryptMeta(key, encMeta) {
    if (!encMeta || encMeta.indexOf('e2e1:') !== 0) throw new Error('加密信息不完整');
    var bytes = b64urlDec(encMeta.slice(5));
    var pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: new TextEncoder().encode('ymtf-e2e-meta-v1') },
      key, bytes.subarray(12));
    var meta = JSON.parse(new TextDecoder().decode(pt));
    if (!meta || meta.v !== 1 || !Number.isInteger(meta.size) || meta.size < 1) throw new Error('加密信息不合法');
    meta.baseNonce = b64urlDec(meta.nonce);
    if (meta.baseNonce.length !== 8) throw new Error('加密信息不合法');
    return meta;
  }
  async function encryptChunk(key, baseNonce, index, plainBuf) {
    return crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonceFor(baseNonce, index), additionalData: aadFor(index) }, key, plainBuf);
  }
  async function decryptChunk(key, baseNonce, index, cipherBuf) {
    return crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonceFor(baseNonce, index), additionalData: aadFor(index) }, key, cipherBuf);
  }

  var api = {
    CHUNK_BYTES: CHUNK_BYTES, TAG_BYTES: TAG_BYTES,
    b64urlEnc: b64urlEnc, b64urlDec: b64urlDec,
    chunkCount: chunkCount, cipherSize: cipherSize,
    generateKey: generateKey, importKey: importKey,
    encryptMeta: encryptMeta, decryptMeta: decryptMeta,
    encryptChunk: encryptChunk, decryptChunk: decryptChunk,
  };
  global.YmtfE2E = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
