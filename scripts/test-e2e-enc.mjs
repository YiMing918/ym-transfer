// test-e2e-enc.mjs — v1.3.0 端到端加密 + 分片断点续传测试
// 假 S3 分片接口（拦截 fetch）+ 真 handler + 真加密格式代码（public/e2e-crypto.js）：
// 加密建单（服务端不见原文件名）→ 分片传一半中断 → 查已传分片续传补齐 →
// 合并 → 确认 → 打开下载页不计数 → claim 计数领密文 → 本地解密还原 →
// 领满 3 次后第 4 次拒绝。另测错令牌不能操作分片、密文篡改/调序解不开。
import assert from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { createMockEnv, callHandler } from './mock.mjs';
import * as uploadInit from '../functions/api/upload-init.js';
import * as uploadPart from '../functions/api/upload-part.js';
import * as uploadComplete from '../functions/api/upload-complete.js';
import * as downloadRoute from '../functions/d/[id].js';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
// e2e-crypto.js 是浏览器脚本（挂 window.YmtfE2E），在 Node 里原样执行同一份发货代码
vm.runInThisContext(readFileSync(new URL('../public/e2e-crypto.js', import.meta.url), 'utf8'));
const E2E = globalThis.YmtfE2E;

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n    ${String(e.message || e).split('\n')[0]}`); }
}

// 假 S3：分片状态表；拦截发往假端点的分片相关请求，其余放行（CopyObject 由 mock.mjs 拦）
const mock = createMockEnv();
const store = mock.store;
const uploads = new Map(); // uploadId -> {key, parts: Map<n,{etag,body}>}
const prevFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.host !== new URL(mock.env.R2_S3_ENDPOINT).host) return prevFetch(input, init);
  const method = String(init.method || 'GET').toUpperCase();
  const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ''));
  const headers = new Headers(init.headers || {});
  if (headers.get('x-amz-copy-source')) return prevFetch(input, init); // 交给 mock 的 CopyObject 拦截
  if (method === 'POST' && url.searchParams.has('uploads')) {
    const uploadId = 'test-upload-' + randomBytes(6).toString('hex');
    uploads.set(uploadId, { key, parts: new Map() });
    return new Response(`<InitiateMultipartUploadResult><Bucket>ym-transfer-files</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
  }
  const uploadId = url.searchParams.get('uploadId');
  const up = uploads.get(uploadId);
  if (method === 'PUT' && url.searchParams.has('partNumber')) {
    if (!up) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
    const n = Number(url.searchParams.get('partNumber'));
    const body = Buffer.from(init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : init.body);
    const etag = createHash('md5').update(body).digest('hex');
    up.parts.set(n, { etag, body });
    return new Response(null, { status: 200, headers: { ETag: `"${etag}"` } });
  }
  if (!up) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404 });
  if (method === 'GET') {
    const partsXml = [...up.parts.entries()].sort((a, b) => a[0] - b[0])
      .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>"${p.etag}"</ETag><Size>${p.body.length}</Size></Part>`).join('');
    return new Response(`<ListPartsResult>${partsXml}</ListPartsResult>`, { status: 200 });
  }
  if (method === 'POST') { // 合并
    const xml = String(init.body || '');
    const nums = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
    const body = Buffer.concat(nums.map((n) => up.parts.get(n).body));
    store.set(up.key, { size: body.length, body });
    uploads.delete(uploadId);
    return new Response('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>', { status: 200 });
  }
  if (method === 'DELETE') { uploads.delete(uploadId); return new Response(null, { status: 204 }); }
  return new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 });
};

const call = (mod, opts) => callHandler(mod, { env: mock.env, waitUntil: mock.waitUntil, ...opts });
const post = (mod, body) => call(mod, { method: 'POST', url: 'http://localhost/api/x', headers: { 'content-type': 'application/json' }, body });

// 明文 40MiB+123 字节 → 3 个加密块（16MiB×2 + 尾块）
const plain = randomBytes(40 * 1024 * 1024 + 123);
const plainSha = createHash('sha256').update(plain).digest('hex');
const { key, rawB64 } = await E2E.generateKey();
const baseNonce = crypto.getRandomValues(new Uint8Array(8));
const encMeta = await E2E.encryptMeta(key, { name: '秘密文件.zip', mime: 'application/zip', size: plain.length, baseNonce });
const cipherChunks = [];
for (let i = 0; i < E2E.chunkCount(plain.length); i++) {
  const slice = plain.subarray(i * E2E.CHUNK_BYTES, Math.min(plain.length, (i + 1) * E2E.CHUNK_BYTES));
  cipherChunks.push(Buffer.from(await E2E.encryptChunk(key, baseNonce, i, slice)));
}

let id, token, uploadId;
await test('加密建单：服务端只存密文元数据，库里没有原文件名/原类型', async () => {
  const r = await post(uploadInit, { encrypted: true, enc_meta: encMeta, plain_size: plain.length, size: E2E.cipherSize(plain.length) });
  assert.ok(r.json.ok, JSON.stringify(r.json));
  id = r.json.data.id; token = r.json.data.delete_token;
  const row = mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
  assert.strictEqual(row.mime, 'application/x-ymtf-e2e');
  assert.ok(row.orig_name.startsWith('e2e1:'));
  assert.ok(!JSON.stringify(row).includes('秘密文件'), '原文件名不得进库');
  assert.strictEqual(row.max_downloads, 3);
});
await test('错删除令牌不能操作分片', async () => {
  const r = await post(uploadPart, { action: 'start', id, delete_token: 'wrong-token' });
  assert.strictEqual(r.res.status, 403);
});
await test('分片传一半中断 → 查已传分片 → 只补缺片续传', async () => {
  let r = await post(uploadPart, { action: 'start', id, delete_token: token });
  assert.ok(r.json.ok, JSON.stringify(r.json));
  uploadId = r.json.data.upload_id;
  // 只传第 1、3 片（模拟第 2 片中断没传上）
  for (const n of [1, 3]) {
    const s = await post(uploadPart, { action: 'sign', id, delete_token: token, upload_id: uploadId, part_number: n, part_size: cipherChunks[n - 1].length });
    assert.ok(s.json.ok, JSON.stringify(s.json));
    const put = await fetch(s.json.data.upload_url, { method: 'PUT', body: cipherChunks[n - 1] });
    assert.ok(put.ok && put.headers.get('etag'), '分片 PUT 应回 ETag');
  }
  // 中断后回来对账：服务器说已有 1、3 片
  r = await post(uploadPart, { action: 'list', id, delete_token: token, upload_id: uploadId });
  assert.deepStrictEqual(r.json.data.parts.map((p) => p.part_number), [1, 3]);
  // 清单不完整时合并应被拒（缺第 2 片）
  const bad = await post(uploadPart, { action: 'complete', id, delete_token: token, upload_id: uploadId,
    parts: r.json.data.parts.map((p) => ({ part_number: p.part_number, etag: p.etag })) });
  assert.strictEqual(bad.res.status, 400);
  // 补第 2 片
  const s = await post(uploadPart, { action: 'sign', id, delete_token: token, upload_id: uploadId, part_number: 2, part_size: cipherChunks[1].length });
  const put = await fetch(s.json.data.upload_url, { method: 'PUT', body: cipherChunks[1] });
  assert.ok(put.ok);
  r = await post(uploadPart, { action: 'list', id, delete_token: token, upload_id: uploadId });
  assert.deepStrictEqual(r.json.data.parts.map((p) => p.part_number), [1, 2, 3]);
  const done = await post(uploadPart, { action: 'complete', id, delete_token: token, upload_id: uploadId,
    parts: r.json.data.parts.map((p) => ({ part_number: p.part_number, etag: p.etag })) });
  assert.ok(done.json.ok, JSON.stringify(done.json));
});
await test('确认转正：响应不回吐加密元数据串当文件名', async () => {
  const r = await post(uploadComplete, { id, delete_token: token });
  assert.ok(r.json.ok, JSON.stringify(r.json));
  assert.strictEqual(r.json.data.name, '加密文件');
  assert.strictEqual(r.json.data.encrypted, true);
  assert.ok(!JSON.stringify(r.json).includes('e2e1:'), 'enc_meta 不应出现在确认响应');
});
await test('打开下载页不计数；claim 计数领密文，本地解密还原', async () => {
  let r = await call(downloadRoute, { method: 'GET', url: `http://localhost/d/${id}`, params: { id } });
  assert.strictEqual(r.res.status, 200);
  assert.ok(r.text.includes('加密文件'));
  let row = mock.env.DB.prepare('SELECT downloads FROM files WHERE id = ?').bind(id).first();
  assert.strictEqual(row.downloads, 0, '看页不得计数');
  r = await call(downloadRoute, { method: 'GET', url: `http://localhost/d/${id}?claim=1`, params: { id } });
  assert.ok(r.json.ok, r.text.slice(0, 200));
  row = mock.env.DB.prepare('SELECT downloads, r2_key FROM files WHERE id = ?').bind(id).first();
  assert.strictEqual(row.downloads, 1);
  // 用 claim 回的 enc_meta + 链接密钥解密存储里的密文
  const key2 = await E2E.importKey(rawB64);
  const meta = await E2E.decryptMeta(key2, r.json.data.enc_meta);
  assert.strictEqual(meta.name, '秘密文件.zip');
  assert.strictEqual(meta.size, plain.length);
  const cipher = store.get(row.r2_key).body;
  assert.strictEqual(cipher.length, E2E.cipherSize(plain.length));
  const parts = [];
  let pos = 0;
  for (let i = 0; i < E2E.chunkCount(meta.size); i++) {
    const plainLen = Math.min(E2E.CHUNK_BYTES, meta.size - i * E2E.CHUNK_BYTES);
    const pt = await E2E.decryptChunk(key2, meta.baseNonce, i, cipher.subarray(pos, pos + plainLen + E2E.TAG_BYTES));
    parts.push(Buffer.from(pt)); pos += plainLen + E2E.TAG_BYTES;
  }
  assert.strictEqual(createHash('sha256').update(Buffer.concat(parts)).digest('hex'), plainSha);
});
await test('领满 3 次后第 4 次拒绝（规则不破）', async () => {
  for (let i = 0; i < 2; i++) {
    const r = await call(downloadRoute, { method: 'GET', url: `http://localhost/d/${id}?claim=1`, params: { id } });
    assert.ok(r.json.ok);
  }
  const r4 = await call(downloadRoute, { method: 'GET', url: `http://localhost/d/${id}?claim=1`, params: { id } });
  assert.ok(!r4.json || !r4.json.ok, '第 4 次应被拒');
});
await test('密文篡改/块调序/错密钥都解不开', async () => {
  const tampered = Buffer.from(cipherChunks[0]); tampered[10] ^= 1;
  await assert.rejects(() => E2E.decryptChunk(key, baseNonce, 0, tampered));
  await assert.rejects(() => E2E.decryptChunk(key, baseNonce, 0, cipherChunks[1].subarray(0, cipherChunks[0].length)));
  const wrong = await E2E.generateKey();
  await assert.rejects(() => E2E.decryptMeta(wrong.key, encMeta));
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
