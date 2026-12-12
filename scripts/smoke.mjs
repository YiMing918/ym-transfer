// smoke.mjs — 本地冒烟测试（Node 内置模块，零依赖）
// 覆盖：SigV4 预签名（独立验证器重算签名）、upload-init / upload-complete /
// 下载跳转 / 清理 / 统计 / 限流 / 容量上限 / 文件名清洗。
// 用法：node scripts/smoke.mjs；任一失败即 exit 1。
import assert from 'node:assert';
import { createHash, createHmac } from 'node:crypto';
import { createMockEnv, callHandler } from './mock.mjs';
import { presignPut, presignGet } from '../functions/_lib/r2sign.js';
import * as uploadInit from '../functions/api/upload-init.js';
import * as uploadComplete from '../functions/api/upload-complete.js';
import * as deleteApi from '../functions/api/delete.js';
import * as cleanupApi from '../functions/api/cleanup.js';
import * as statsApi from '../functions/api/stats.js';
import * as downloadRoute from '../functions/d/[id].js';
import { TOTAL_CAP_BYTES } from '../functions/_lib/consts.js';

const SECRET = 'test-secret-access-key-0123456789abcdef';
const ENDPOINT = 'https://00000000000000000000000000000000.r2.cloudflarestorage.com';
const FIXED_NOW = new Date('2026-11-10T00:00:00.000Z');

const rfc3986 = (s) => encodeURIComponent(s).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// 独立验证器：按 AWS SigV4 规范，用 node:crypto（与 r2sign.js 的 WebCrypto 是两套实现）
// 从预签名 URL 反推签名，比对是否一致。两套实现一致 → 签名算法大概率正确。
function verifyPresigned(urlStr, secretKey, { method, contentType }) {
  const url = new URL(urlStr);
  const params = new URLSearchParams(url.search);
  const sig = params.get('X-Amz-Signature');
  if (!sig) return { ok: false, reason: 'URL 里没有 X-Amz-Signature' };
  params.delete('X-Amz-Signature');
  const cq = [...params.keys()].sort().map((k) => `${rfc3986(k)}=${rfc3986(params.get(k))}`).join('&');
  const amzDate = params.get('X-Amz-Date');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  let canonicalHeaders, signedHeaders;
  if (method === 'PUT') {
    canonicalHeaders = `content-type:${contentType}\nhost:${url.host}\n`;
    signedHeaders = 'content-type;host';
  } else {
    canonicalHeaders = `host:${url.host}\n`;
    signedHeaders = 'host';
  }
  const canonicalRequest = [method, url.pathname, cq, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const h = (key, msg) => createHmac('sha256', key).update(msg).digest();
  const kDate = h('AWS4' + secretKey, dateStamp);
  const kRegion = h(kDate, 'auto');
  const kService = h(kRegion, 's3');
  const kSigning = h(kService, 'aws4_request');
  const calc = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return { ok: calc === sig, reason: calc === sig ? '' : `签名不符：重算=${calc}，URL里=${sig}` };
}

let pass = 0, fail = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}\n    ${String(e.message || e).split('\n')[0]}`);
  }
}
const eq = (a, b, msg) => assert.strictEqual(a, b, msg || `期望 ${b}，实际 ${a}`);
const ok = (v, msg) => assert.ok(v, msg || '期望为真');

function freshEnv() {
  return createMockEnv();
}
function apiHeaders(ip = '1.2.3.4') {
  return { 'Content-Type': 'application/json', 'cf-connecting-ip': ip };
}
async function initFile(mock, { name = '测试文件.zip', mime = 'application/zip', size = 1000, hours = 24, maxDownloads = null, ip = '1.2.3.4' } = {}) {
  return callHandler(uploadInit, {
    method: 'POST', url: 'http://localhost/api/upload-init',
    headers: apiHeaders(ip),
    body: { name, mime, size, expires_hours: hours, max_downloads: maxDownloads },
    env: mock.env, waitUntil: mock.waitUntil,
  });
}
function insertFileRow(mock, { id, r2Key, name = 'x.bin', mime = 'application/octet-stream', size = 1000, status = 'ready', expiresInSec = 86400, createdAgoSec = 0, downloads = 0, maxDownloads = null }) {
  const now = Math.floor(Date.now() / 1000);
  mock.env.DB.prepare(`INSERT INTO files (id, r2_key, orig_name, mime, size_bytes, status, expires_at, downloads, max_downloads, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, r2Key, name, mime, size, status, now + expiresInSec, downloads, maxDownloads, now - createdAgoSec).run();
}

console.log('— SigV4 预签名 —');
await test('presignPut：固定输入，独立验证器重算签名一致', async () => {
  const env = freshEnv().env;
  const s = await presignPut(env, 'f/2026/11/abc123', 'application/pdf', 21600, FIXED_NOW);
  ok(s.url.startsWith(ENDPOINT + '/ym-transfer-files/f/2026/11/abc123?'), 'URL 应指向 R2 端点与对象键');
  ok(s.url.includes('X-Amz-Expires=21600'), '过期时间应为 21600 秒');
  eq(s.headers['Content-Type'], 'application/pdf');
  const v = verifyPresigned(s.url, SECRET, { method: 'PUT', contentType: 'application/pdf' });
  ok(v.ok, v.reason);
});
await test('presignGet：中文文件名，response-content-disposition 编码正确且签名一致', async () => {
  const env = freshEnv().env;
  const name = '我的 文件（终版）.pdf';
  const s = await presignGet(env, 'f/2026/11/abc123', { contentType: 'application/pdf', filename: name, expiresSec: 3600, now: FIXED_NOW });
  const u = new URL(s.url);
  const disp = u.searchParams.get('response-content-disposition');
  ok(disp && disp.startsWith("attachment;filename*=UTF-8''"), '应带 RFC 5987 下载文件名');
  ok(!disp.includes(' '), 'disposition 值里不应有空格（避免 + 与 %20 歧义）');
  ok(u.searchParams.get('response-content-type') === 'application/pdf', '应带 response-content-type');
  const v = verifyPresigned(s.url, SECRET, { method: 'GET' });
  ok(v.ok, v.reason);
});
await test('presignPut：凭据缺失时抛错', async () => {
  const env = freshEnv().env;
  delete env.R2_SECRET_ACCESS_KEY;
  let threw = false;
  try { await presignPut(env, 'f/2026/11/x', 'text/plain', 600, FIXED_NOW); } catch { threw = true; }
  ok(threw, '应抛错');
});

console.log('— upload-init —');
await test('正常创建：返回 id、上传地址、下载链接，D1 里是 pending', async () => {
  const mock = freshEnv();
  const r = await initFile(mock, { name: '报告.pdf', mime: 'application/pdf', size: 12345, hours: 72 });
  eq(r.res.status, 200);
  ok(r.json.ok);
  ok(/^[0-9a-f]{32}$/.test(r.json.data.id), 'id 应为 32 位 hex');
  ok(r.json.data.upload_url.includes('X-Amz-Signature='), '应有签名');
  eq(r.json.data.download_url, `http://localhost/d/${r.json.data.id}`);
  eq(r.json.data.expires_at - Math.floor(Date.now() / 1000) > 24 * 3600 - 5, true, '有效期应约 24 小时（请求里的 72 小时已被统一口径忽略）');
  const row = mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(r.json.data.id).first();
  eq(row.status, 'pending');
  eq(row.orig_name, '报告.pdf');
  ok(/^staging\/[0-9a-f]{32}$/.test(row.r2_key), 'pending 的 R2 键应为临时键 staging/uuid（M11），不含原文件名');
  ok(r.json.data.upload_url.includes('/staging/'), '上传地址应指向临时键');
  ok(!row.r2_key.includes('报告'), 'R2 键不应含原文件名');
});
await test('大小校验：0、负数、超 5GB、非整数都 400', async () => {
  const mock = freshEnv();
  for (const size of [0, -1, 5 * 1024 * 1024 * 1024 + 1, 1.5, '100', null]) {
    const r = await initFile(mock, { size });
    eq(r.res.status, 400, `size=${size} 应 400`);
    eq(r.json.error.code, 'bad_size');
  }
});
await test('大小边界：正好 5GB 通过', async () => {
  const mock = freshEnv();
  const r = await initFile(mock, { size: 5 * 1024 * 1024 * 1024 });
  eq(r.res.status, 200);
});
await test('有效期统一 24 小时：请求带什么 expires_hours 都忽略，存入的到期时间恒为约 24 小时后', async () => {
  const mock = freshEnv();
  for (const hours of [0, 2, 48, '24', null, 1, 168]) {
    const r = await initFile(mock, { hours });
    eq(r.res.status, 200, `hours=${hours} 应通过（统一口径，不再校验自选值）`);
    const expect = Math.floor(Date.now() / 1000) + 24 * 3600;
    if (Math.abs(r.json.data.expires_at - expect) > 15) throw new Error(`expires_at 应约为 24 小时后，实际差 ${r.json.data.expires_at - expect} 秒`);
    const row = mock.env.DB.prepare('SELECT expires_at FROM files WHERE id = ?').bind(r.json.data.id).first();
    eq(row.expires_at, r.json.data.expires_at, '存入的 expires_at 应与返回一致');
  }
});
await test('下载次数统一 3 次：请求带什么 max_downloads 都忽略，存入与返回恒为 3', async () => {
  const mock = freshEnv();
  for (const md of [null, 0, 1, 5, 10, 100, '5']) {
    const r = await initFile(mock, { maxDownloads: md });
    eq(r.res.status, 200, `max_downloads=${md} 应通过（统一口径）`);
    eq(r.json.data.max_downloads, 3, '返回的 max_downloads 应恒为 3');
    const row = mock.env.DB.prepare('SELECT max_downloads FROM files WHERE id = ?').bind(r.json.data.id).first();
    eq(row.max_downloads, 3, '存入的 max_downloads 应恒为 3');
  }
});
await test('容量上限：站内差 1GB 满时，传 2GB 拒绝、传 1GB 通过', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: 'a'.repeat(32), r2Key: 'f/2026/11/aaa', size: TOTAL_CAP_BYTES - 1 * 1024 * 1024 * 1024, status: 'ready' });
  const r2 = await initFile(mock, { size: 2 * 1024 * 1024 * 1024 });
  eq(r2.res.status, 413);
  eq(r2.json.error.code, 'quota_full');
  const r1 = await initFile(mock, { size: 1 * 1024 * 1024 * 1024 });
  eq(r1.res.status, 200, '差 1GB 满 + 1GB = 正好满额应通过');
});
await test('容量统计：已过期的 ready 不占容量，超时 pending 不占容量', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: 'b'.repeat(32), r2Key: 'f/2026/11/bbb', size: 9 * 1024 * 1024 * 1024, status: 'ready', expiresInSec: -10 });
  insertFileRow(mock, { id: 'c'.repeat(32), r2Key: 'f/2026/11/ccc', size: 9 * 1024 * 1024 * 1024, status: 'pending', createdAgoSec: 25200 });
  const r = await initFile(mock, { size: 5 * 1024 * 1024 * 1024 });
  eq(r.res.status, 200, '过期与超时 pending 不应占容量');
});
await test('限流：同一 IP 每小时 10 次，第 11 次 429；不同 IP 不受影响', async () => {
  const mock = freshEnv();
  for (let i = 0; i < 10; i++) {
    const r = await initFile(mock, { size: 100, ip: '9.9.9.9' });
    eq(r.res.status, 200, `第 ${i + 1} 次应通过`);
  }
  const r11 = await initFile(mock, { size: 100, ip: '9.9.9.9' });
  eq(r11.res.status, 429);
  eq(r11.json.error.code, 'rate_limited');
  const other = await initFile(mock, { size: 100, ip: '8.8.8.8' });
  eq(other.res.status, 200, '不同 IP 不应被限');
});
await test('文件名清洗：路径分隔符与控制字符被去掉', async () => {
  const mock = freshEnv();
  const r = await initFile(mock, { name: '../../etc/passwd\u0001.apk', size: 100 });
  eq(r.res.status, 200);
  const row = mock.env.DB.prepare('SELECT orig_name FROM files WHERE id = ?').bind(r.json.data.id).first();
  ok(!row.orig_name.includes('/') && !row.orig_name.includes('\\'), '不应含路径分隔符');
  ok(!/[\u0000-\u001f]/.test(row.orig_name), '不应含控制字符');
});
await test('两次创建 id 与 R2 键都不相同', async () => {
  const mock = freshEnv();
  const a = await initFile(mock, { size: 100 });
  const b = await initFile(mock, { size: 100 });
  ok(a.json.data.id !== b.json.data.id, 'id 应不同');
  const ra = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(a.json.data.id).first();
  const rb = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(b.json.data.id).first();
  ok(ra.r2_key !== rb.r2_key, 'R2 键应不同');
});

console.log('— upload-complete —');
await test('正常确认：R2 有对象且大小一致 → ready，重复确认幂等', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const token = init.json.data.delete_token;
  const row = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first();
  await mock.env.FILES.put(row.r2_key, Buffer.alloc(1000, 7));
  const r = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 200);
  ok(r.json.data.download_url.endsWith('/d/' + id));
  // M11 转正结果：记录的键换成正式键 files/<同一 uuid>，临时对象已删、
  // 正式对象在且大小对
  const after = mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
  eq(after.status, 'ready');
  eq(after.r2_key, 'files/' + row.r2_key.slice('staging/'.length), 'r2_key 应换成正式键');
  eq(await mock.env.FILES.head(row.r2_key), null, '临时对象应被删掉');
  const finalHead = await mock.env.FILES.head(after.r2_key);
  ok(finalHead && finalHead.size === 1000, '正式对象应存在且大小一致');
  const again = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(again.res.status, 200, '重复确认应幂等成功');
});
await test('M11：确认后往旧临时键再写不同内容，正式文件不变、下载仍指正式键', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const token = init.json.data.delete_token;
  const stagingKey = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first().r2_key;
  await mock.env.FILES.put(stagingKey, Buffer.alloc(1000, 7));
  const comp = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(comp.res.status, 200);
  const finalKey = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first().r2_key;
  // 攻击者拿没过期的旧上传地址再 PUT（在 mock 里等价于直接往临时键写）
  await mock.env.FILES.put(stagingKey, Buffer.alloc(1000, 9));
  const stored = mock.store.get(finalKey);
  ok(stored && stored.body.equals(Buffer.alloc(1000, 7)), '正式对象内容应仍是原文件');
  const dl = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + id + '?dl=1', params: { id }, env: mock.env, waitUntil: mock.waitUntil });
  eq(dl.res.status, 302);
  ok(new URL(dl.res.headers.get('Location')).pathname.endsWith('/' + finalKey), '下载直链应指向正式键');
});
await test('M11：转存失败 → 500 copy_failed，仍是 pending、临时对象保留可重试确认', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const stagingKey = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first().r2_key;
  await mock.env.FILES.put(stagingKey, Buffer.alloc(1000, 7));
  // 把 S3 端点改到连不上的地址，模拟 CopyObject 失败（拦截层主机名对不上会放行真 fetch，立即连接失败）
  mock.env.R2_S3_ENDPOINT = 'http://127.0.0.1:9';
  const r = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: init.json.data.delete_token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 500);
  eq(r.json.error.code, 'copy_failed');
  const after = mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
  eq(after.status, 'pending', '转存失败不许转 ready');
  eq(after.r2_key, stagingKey, '记录仍应指向临时键');
  ok(await mock.env.FILES.head(stagingKey), '临时对象应保留，用户重试确认即可');
});
await test('确认所有权：不带令牌 / 错令牌 → 403，文件仍是 pending', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const row = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first();
  await mock.env.FILES.put(row.r2_key, Buffer.alloc(1000, 7));
  const noTok = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id }, env: mock.env, waitUntil: mock.waitUntil });
  eq(noTok.res.status, 403);
  eq(noTok.json.error.code, 'forbidden');
  const badTok = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: 'f'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(badTok.res.status, 403);
  const after = mock.env.DB.prepare('SELECT status FROM files WHERE id = ?').bind(id).first();
  eq(after.status, 'pending', '令牌不对不许把文件转 ready');
});
await test('R2 里没有对象 → 400 not_uploaded', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const r = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id: init.json.data.id, delete_token: init.json.data.delete_token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 400);
  eq(r.json.error.code, 'not_uploaded');
});
await test('大小不一致 → 400 size_mismatch', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const row = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first();
  await mock.env.FILES.put(row.r2_key, Buffer.alloc(999, 7));
  const r = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: init.json.data.delete_token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 400);
  eq(r.json.error.code, 'size_mismatch');
});

console.log('— 下载 /d/:id —');
await test('就绪且未过期 → 302 到预签名 GET，带原文件名；不限次文件不写下载计数（C-35）', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: 'd'.repeat(32), r2Key: 'f/2026/11/ddd', name: '合同（最终版）.pdf', mime: 'application/pdf', size: 500, status: 'ready' });
  await mock.env.FILES.put('f/2026/11/ddd', Buffer.alloc(500, 1));
  const r = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + 'd'.repeat(32) + '?dl=1', params: { id: 'd'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 302);
  const loc = r.res.headers.get('Location');
  ok(loc && loc.includes('X-Amz-Signature='), '应跳转到预签名 URL');
  const disp = new URL(loc).searchParams.get('response-content-disposition');
  ok(disp && disp.includes('UTF-8'), '应带原文件名下载');
  await mock.drainWaitUntil();
  const row = mock.env.DB.prepare('SELECT downloads FROM files WHERE id = ?').bind('d'.repeat(32)).first();
  eq(row.downloads, 0, '不限次文件不再逐次写计数，downloads 应保持 0（C-35；限次计数见 test-c-fixes.mjs）');
});
await test('已过期 → 404 中文页，且懒清理删掉 R2 对象与记录', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: 'e'.repeat(32), r2Key: 'f/2026/11/eee', size: 500, status: 'ready', expiresInSec: -5 });
  await mock.env.FILES.put('f/2026/11/eee', Buffer.alloc(500, 1));
  const r = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + 'e'.repeat(32) + '?dl=1', params: { id: 'e'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 404);
  ok(r.text.includes('过期'), '应提示已过期');
  await mock.drainWaitUntil();
  eq(await mock.env.FILES.head('f/2026/11/eee'), null, 'R2 对象应被删');
  eq(mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind('e'.repeat(32)).first(), null, 'D1 记录应被删');
});
await test('下载次数用完 → 404 中文页；不立即删文件，只收紧有效期（已签发直链可下完）', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: '9'.repeat(32), r2Key: 'f/2026/11/999', size: 500, status: 'ready', downloads: 5, maxDownloads: 5 });
  await mock.env.FILES.put('f/2026/11/999', Buffer.alloc(500, 1));
  const r = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + '9'.repeat(32) + '?dl=1', params: { id: '9'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 404);
  ok(r.text.includes('下载次数'), '应提示下载次数已用完');
  await mock.drainWaitUntil();
  ok(await mock.env.FILES.head('f/2026/11/999'), 'R2 对象不应立即删（已领直链的人可能还在下载）');
  const row = mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind('9'.repeat(32)).first();
  ok(row, 'D1 记录应保留到有效期收紧后由过期清理删除');
  const now = Math.floor(Date.now() / 1000);
  ok(row.expires_at <= now + 3600, '有效期应被收紧到 1 小时内');
});
await test('下载次数未用完 → 302；不限次数时多次下载都放行', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: 'a'.repeat(32), r2Key: 'f/2026/11/aaa', size: 100, status: 'ready', downloads: 4, maxDownloads: 5 });
  await mock.env.FILES.put('f/2026/11/aaa', Buffer.alloc(100, 1));
  const r1 = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + 'a'.repeat(32) + '?dl=1', params: { id: 'a'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r1.res.status, 302, '4/5 次应放行');
  insertFileRow(mock, { id: 'b'.repeat(32), r2Key: 'f/2026/11/bbb', size: 100, status: 'ready', downloads: 100, maxDownloads: null });
  await mock.env.FILES.put('f/2026/11/bbb', Buffer.alloc(100, 1));
  const r2 = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + 'b'.repeat(32) + '?dl=1', params: { id: 'b'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r2.res.status, 302, '不限次数时 100 次后仍应放行');
});
await test('未传完（pending）/不存在/非法 id → 404 中文页', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: 'f'.repeat(32), r2Key: 'f/2026/11/fff', size: 100, status: 'pending' });
  const r1 = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + 'f'.repeat(32) + '?dl=1', params: { id: 'f'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r1.res.status, 404);
  ok(r1.text.includes('上传中'), 'pending 应提示还在上传');
  const r2 = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + '0'.repeat(32) + '?dl=1', params: { id: '0'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r2.res.status, 404);
  const r3 = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/abc', params: { id: 'abc' }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r3.res.status, 404);
});

console.log('— 清理 /api/cleanup —');
await test('密钥不对/缺失 → 401', async () => {
  const mock = freshEnv();
  const r1 = await callHandler(cleanupApi, { method: 'POST', url: 'http://localhost/api/cleanup', headers: { 'X-Task-Secret': 'wrong' }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r1.res.status, 401);
  const r2 = await callHandler(cleanupApi, { method: 'POST', url: 'http://localhost/api/cleanup', headers: {}, env: mock.env, waitUntil: mock.waitUntil });
  eq(r2.res.status, 401);
});
await test('正确密钥：删过期 ready、超时 pending；保留新鲜的与尚在上传窗口内的 pending（哪怕其短有效期已过）', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: '1'.repeat(32), r2Key: 'f/2026/11/111', size: 100, status: 'ready', expiresInSec: -10 });
  insertFileRow(mock, { id: '2'.repeat(32), r2Key: 'f/2026/11/222', size: 100, status: 'pending', expiresInSec: -10 });
  insertFileRow(mock, { id: '3'.repeat(32), r2Key: 'f/2026/11/333', size: 100, status: 'pending', expiresInSec: 86400, createdAgoSec: 25200 });
  insertFileRow(mock, { id: '4'.repeat(32), r2Key: 'f/2026/11/444', size: 100, status: 'ready', expiresInSec: 86400 });
  insertFileRow(mock, { id: '5'.repeat(32), r2Key: 'f/2026/11/555', size: 100, status: 'pending', expiresInSec: 86400, createdAgoSec: 100 });
  for (const k of ['111', '222', '333', '444', '555']) await mock.env.FILES.put('f/2026/11/' + k, Buffer.alloc(100, 2));
  const r = await callHandler(cleanupApi, { method: 'POST', url: 'http://localhost/api/cleanup', headers: { 'X-Task-Secret': 'test-task-secret' }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 200);
  // 222 是 pending 且有效期已过、但创建时间还新（尚在 6 小时上传窗口内）：
  // v1.1.5 起 cleanup 第一分支只管 ready，pending 一律等 PENDING_TTL 超时
  // 才清，否则慢传大文件会被中途误删——本轮应保留 222。
  eq(r.json.data.deleted, 2, '应删 2 个（过期 ready + 超时 pending）');
  for (const k of ['111', '333']) eq(await mock.env.FILES.head('f/2026/11/' + k), null, `R2 对象 ${k} 应被删`);
  for (const k of ['222', '444', '555']) ok(await mock.env.FILES.head('f/2026/11/' + k), `R2 对象 ${k} 应保留`);
  eq(mock.env.DB.prepare('SELECT COUNT(*) AS n FROM files').first().n, 3, 'D1 应剩 3 行');
});

console.log('— 统计 /api/stats —');
await test('返回已用字节与文件数', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: '6'.repeat(32), r2Key: 'f/2026/11/666', size: 1000, status: 'ready' });
  insertFileRow(mock, { id: '7'.repeat(32), r2Key: 'f/2026/11/777', size: 2000, status: 'ready' });
  insertFileRow(mock, { id: '8'.repeat(32), r2Key: 'f/2026/11/888', size: 9999, status: 'ready', expiresInSec: -5 });
  const r = await callHandler(statsApi, { method: 'GET', url: 'http://localhost/api/stats', env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 200);
  eq(r.json.data.used_bytes, 3000, '过期文件不应计入');
  eq(r.json.data.file_count, 2);
  eq(r.json.data.total_cap_bytes, TOTAL_CAP_BYTES);
  eq(r.json.data.max_file_bytes, 5 * 1024 * 1024 * 1024);
});

console.log('— 删除令牌 /api/delete —');
await test('建单发令牌：返回 32 位 hex，库里只存它的 SHA-256 哈希', async () => {
  const mock = freshEnv();
  const r = await initFile(mock, { size: 100 });
  eq(r.res.status, 200);
  const token = r.json.data.delete_token;
  ok(/^[0-9a-f]{32}$/.test(token), 'delete_token 应为 32 位 hex');
  const row = mock.env.DB.prepare('SELECT delete_token_hash FROM files WHERE id = ?').bind(r.json.data.id).first();
  const expect = createHash('sha256').update(token).digest('hex');
  eq(row.delete_token_hash, expect, '库里应只存令牌的 SHA-256');
  ok(row.delete_token_hash !== token, '库里不应存令牌明文');
});
await test('凭令牌删除：对象与记录都没了，下载链接随即 404', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const token = init.json.data.delete_token;
  const row = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first();
  await mock.env.FILES.put(row.r2_key, Buffer.alloc(1000, 7));
  const comp = await callHandler(uploadComplete, { method: 'POST', url: 'http://localhost/api/upload-complete', headers: apiHeaders(), body: { id, delete_token: token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(comp.res.status, 200);
  const finalRow = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first();
  const r = await callHandler(deleteApi, { method: 'POST', url: 'http://localhost/api/delete', headers: apiHeaders(), body: { id, delete_token: token }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 200);
  eq(r.json.data.deleted, true);
  eq(await mock.env.FILES.head(finalRow.r2_key), null, 'R2 正式对象应删');
  eq(mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first(), null, 'D1 记录应删');
  const dl = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + id + '?dl=1', params: { id }, env: mock.env, waitUntil: mock.waitUntil });
  eq(dl.res.status, 404, '删后下载应 404');
});
await test('错令牌删除 → 403，文件与对象都还在', async () => {
  const mock = freshEnv();
  const init = await initFile(mock, { size: 1000 });
  const id = init.json.data.id;
  const row = mock.env.DB.prepare('SELECT r2_key FROM files WHERE id = ?').bind(id).first();
  await mock.env.FILES.put(row.r2_key, Buffer.alloc(1000, 7));
  const r = await callHandler(deleteApi, { method: 'POST', url: 'http://localhost/api/delete', headers: apiHeaders(), body: { id, delete_token: 'e'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 403);
  ok(mock.env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first(), '记录应保留');
  ok(await mock.env.FILES.head(row.r2_key), 'R2 对象应保留');
});
await test('老文件没令牌：删除回 no_token，下载照常（等过期口径不变）', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: '7'.repeat(32), r2Key: 'f/2026/11/777', size: 500, status: 'ready' });
  await mock.env.FILES.put('f/2026/11/777', Buffer.alloc(500, 1));
  const r = await callHandler(deleteApi, { method: 'POST', url: 'http://localhost/api/delete', headers: apiHeaders(), body: { id: '7'.repeat(32), delete_token: 'a'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 400);
  eq(r.json.error.code, 'no_token');
  const dl = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + '7'.repeat(32) + '?dl=1', params: { id: '7'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(dl.res.status, 302, '老文件下载不应受影响');
});
await test('删不存在的文件 → 404；不带令牌 → 400', async () => {
  const mock = freshEnv();
  const r1 = await callHandler(deleteApi, { method: 'POST', url: 'http://localhost/api/delete', headers: apiHeaders(), body: { id: '0'.repeat(32), delete_token: 'a'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r1.res.status, 404);
  const r2 = await callHandler(deleteApi, { method: 'POST', url: 'http://localhost/api/delete', headers: apiHeaders(), body: { id: '0'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r2.res.status, 400);
  eq(r2.json.error.code, 'bad_token');
});
await test('直链有效期 5 分钟：302 的 Location 带 X-Amz-Expires=300', async () => {
  const mock = freshEnv();
  insertFileRow(mock, { id: '8'.repeat(32), r2Key: 'f/2026/11/888', size: 500, status: 'ready', expiresInSec: 86400 });
  await mock.env.FILES.put('f/2026/11/888', Buffer.alloc(500, 1));
  const r = await callHandler(downloadRoute, { method: 'GET', url: 'http://localhost/d/' + '8'.repeat(32) + '?dl=1', params: { id: '8'.repeat(32) }, env: mock.env, waitUntil: mock.waitUntil });
  eq(r.res.status, 302);
  const loc = r.res.headers.get('Location');
  ok(loc && loc.includes('X-Amz-Expires=300'), `直链应 300 秒有效，实际 ${loc}`);
});

console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
if (fail) {
  console.log('失败的用例：' + failures.join('；'));
  process.exit(1);
}
console.log('全部通过 ✓');
