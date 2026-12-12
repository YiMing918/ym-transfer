// d/[id].js — 下载入口：/d/<32 位链接 ID>
// 查元数据 → 未过期且已就绪 → 302 跳转到 R2 预签名 GET（最长 5 分钟、且不超过
// 分享剩余有效期，下载文件名是原文件名）。注意口径：次数限制的是「经本入口
// 领取直链的次数」；直链在有效期内可重复下载，这是预签名直链的固有形态。
// 浏览器直接从 R2 下载，文件字节不经过 Worker。
// 过期/不存在/未传完时返回中文提示页；访问到已过期链接时顺手删掉 R2 对象与记录（懒清理）。

import { nowSec, esc, hitRateLimit, SECURITY_HEADERS, json, fail } from '../_lib/http.js';
import { first, run } from '../_lib/db.js';
import { presignGet, stagingKeyForFinal } from '../_lib/r2sign.js';
import { PRESIGN_GET_TTL_SEC, E2E_MIME } from '../_lib/consts.js';

function gonePage(msg) {
  const safe = esc(msg);
  return new Response(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>文件已失效 - YM 传文件</title><style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:#0b1220;color:#dbe6f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center}h1{font-size:20px}p{color:#8498b3;font-size:14px;line-height:1.8}a{color:#2ea6ff}</style></head><body><div><h1>😕 ${safe}</h1><p>链接不存在、还没传完，或者已经过期被删除了。<br><a href="/">回首页传一个新文件</a></p></div></body></html>`, {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
  });
}

// 普通文件的下载落地页（v1.3.0）：打开链接先看文件名/大小/剩余次数，
// 点「下载」(?dl=1) 才原子计数领直链——聊天软件预览抓取、误点都不烧次数。
function landingPage(row, now) {
  const left = row.max_downloads === null ? '不限次数' : `还可领取 ${Math.max(0, row.max_downloads - row.downloads)} 次`;
  const size = row.size_bytes < 1024 ? row.size_bytes + ' B'
    : row.size_bytes < 1048576 ? (row.size_bytes / 1024).toFixed(1) + ' KB'
    : row.size_bytes < 1073741824 ? (row.size_bytes / 1048576).toFixed(1) + ' MB'
    : (row.size_bytes / 1073741824).toFixed(2) + ' GB';
  const mins = Math.max(0, Math.round((row.expires_at - now) / 60));
  const expiry = mins >= 60 ? `约 ${Math.floor(mins / 60)} 小时 ${mins % 60} 分后删除` : `约 ${mins} 分钟后删除`;
  return new Response(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${esc(row.orig_name)} - YM 传文件</title><style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:#0b1220;color:#dbe6f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center}.box{max-width:460px;word-break:break-all}h1{font-size:19px;line-height:1.5}p{color:#8498b3;font-size:14px;line-height:1.9}a.btn{display:inline-block;margin-top:14px;padding:13px 34px;border-radius:12px;background:#f6821f;color:#201304;font-size:16px;font-weight:700;text-decoration:none}</style></head><body><div class="box"><h1>📄 ${esc(row.orig_name)}</h1><p>大小 ${size} · ${left} · ${expiry}<br>点下面按钮开始下载（计 1 次，领到的直链 5 分钟内有效）。只是打开本页不计数。</p><a class="btn" href="?dl=1">下载文件</a></div></body></html>`, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
  });
}

// 端到端加密文件的下载页（v1.3.0）：打开页面本身不计数、不发直链（聊天软件
// 预览抓取也不会烧次数）；点「解密下载」才走 ?claim=1 原子计数领一次密文
// 直链，密钥从链接 #k= 片段在浏览器本地取、解密全程在浏览器，服务端只发密文。
function decryptPage() {
  return new Response(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>加密文件 - YM 传文件</title><style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:#0b1220;color:#dbe6f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;text-align:center}.box{max-width:460px}h1{font-size:20px}p{color:#8498b3;font-size:14px;line-height:1.8}button{margin-top:14px;padding:13px 28px;border:0;border-radius:12px;background:#f6821f;color:#201304;font-size:16px;font-weight:700;cursor:pointer}button:disabled{opacity:.45}#msg{margin-top:14px;font-size:14px;line-height:1.8;word-break:break-all}</style></head><body><div class="box"><h1>🔒 这是一个加密文件</h1><p>文件在发送方浏览器里加密，密钥就在你打开的这条链接的 # 后面，服务器看不到内容也看不到密钥。点下面按钮后会在你的浏览器里解密并保存；链接最多可领取下载 3 次、24 小时后删除。链接 # 后面那截丢了就再也解不开，请把完整链接发给对方。</p><button id="btn">解密下载</button><div id="msg"></div></div>
<script src="/e2e-crypto.js"></script>
<script>
(function(){
'use strict';
var btn=document.getElementById('btn'), msg=document.getElementById('msg');
function show(t){ msg.textContent=t; }
function fmt(b){ if(b<1024)return b+' B'; if(b<1048576)return (b/1024).toFixed(1)+' KB'; if(b<1073741824)return (b/1048576).toFixed(1)+' MB'; return (b/1073741824).toFixed(2)+' GB'; }
var m=location.hash.match(/k=([A-Za-z0-9_-]+)/);
if(!m){ btn.disabled=true; show('这条链接不完整：缺少 # 后面的密钥，文件解不开。请让发送方把完整链接重新发你（这次打开没有消耗下载次数）。'); return; }
btn.onclick=async function(){
  btn.disabled=true;
  try{
    show('正在领取下载（计 1 次）…');
    var key=await YmtfE2E.importKey(m[1]);
    var r=await fetch(location.pathname+'?claim=1');
    var j=await r.json().catch(function(){ return null; });
    if(!j||!j.ok) throw new Error((j&&j.error&&j.error.message)||'领取失败，链接可能已过期或次数用完');
    var d=j.data;
    var meta=await YmtfE2E.decryptMeta(key,d.enc_meta);
    var totalCipher=YmtfE2E.cipherSize(meta.size);
    // 拉密文：断了自动带 Range 从已收到的位置续拉（最多重试 5 次），已下分块不丢
    var chunks=[], received=0, cipherParts=[];
    while(received<totalCipher){
      try{
        var resp=await fetch(d.url,{headers: received?{'Range':'bytes='+received+'-'}:{}});
        if(!resp.ok&&resp.status!==206) throw new Error('下载密文失败（HTTP '+resp.status+'），直链可能过期，请回本页重新领取（会再计 1 次）');
        var reader=resp.body.getReader();
        for(;;){
          var step=await reader.read();
          if(step.done) break;
          cipherParts.push(step.value); received+=step.value.length;
          show('下载加密文件中… '+fmt(Math.min(received,totalCipher))+' / '+fmt(totalCipher));
        }
        if(received<totalCipher) throw new Error('connection dropped');
      }catch(e){
        if(received>=totalCipher) break;
        if(String(e.message).indexOf('直链可能过期')>=0) throw e;
        chunks.push(1); if(chunks.length>5) throw new Error('网络多次中断，请等网络恢复后重新点按钮（重新领取会再计 1 次）');
        show('网络中断，正在断点续传…（已收到 '+fmt(received)+'）');
        await new Promise(function(res){ setTimeout(res,1500*chunks.length); });
      }
    }
    var cipher=new Uint8Array(totalCipher), off=0;
    for(var i=0;i<cipherParts.length&&off<totalCipher;i++){ var take=Math.min(cipherParts[i].length,totalCipher-off); cipher.set(cipherParts[i].subarray(0,take),off); off+=take; }
    show('下载完成，正在浏览器里解密…');
    var plainParts=[], pos=0, n=YmtfE2E.chunkCount(meta.size);
    for(var c=0;c<n;c++){
      var plainLen=Math.min(YmtfE2E.CHUNK_BYTES, meta.size-c*YmtfE2E.CHUNK_BYTES);
      var cipherLen=plainLen+YmtfE2E.TAG_BYTES;
      var pt=await YmtfE2E.decryptChunk(key,meta.baseNonce,c,cipher.subarray(pos,pos+cipherLen).buffer);
      plainParts.push(pt); pos+=cipherLen;
      show('解密中… '+(c+1)+' / '+n+' 块');
    }
    var blob=new Blob(plainParts,{type:meta.mime||'application/octet-stream'});
    var a=document.createElement('a');
    a.href=URL.createObjectURL(blob); a.download=meta.name||'download';
    document.body.appendChild(a); a.click();
    setTimeout(function(){ URL.revokeObjectURL(a.href); },10000);
    show('✅ 解密完成，已开始保存：'+(meta.name||'')+'（'+fmt(meta.size)+'）。');
  }catch(e){
    show('❌ '+(e.message||e));
    btn.disabled=false;
  }
};
})();
</script></body></html>`, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
  });
}

export async function onRequest(context) {
  const { request, env, params, waitUntil } = context;
  // 只允许 GET/HEAD 发链：其他方法（网页里的图片预取、表单 POST 等）一律
  // 405，绝不计数、绝不签发直链——此前任意方法都计数并 302 发链，随便
  // 一个跨站请求就能烧掉限次名额。
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('只支持 GET/HEAD', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
    });
  }
  const id = String(params.id || '');
  if (!/^[0-9a-f]{32}$/.test(id)) return gonePage('这个下载链接不对');
  // 轻量限流：同一 IP 每小时最多经本入口领 300 次直链（正常分享使用绰绰
  // 有余），防反复刷本入口烧 D1 与签名计算。计数失败关门回 503。
  const rl = await hitRateLimit(env, request, 'download', 300);
  if (rl === false) {
    return new Response('操作太频繁，请稍后再试', { status: 429, headers: { 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
  }
  if (rl === null) {
    return new Response('服务暂时不可用（限流计数失败），请稍后再试', { status: 503, headers: { 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
  }
  const now = nowSec();
  const row = await first(env, 'SELECT * FROM files WHERE id = ?', id);
  if (!row) return gonePage('这个下载链接不存在');
  if (row.status === 'pending') return gonePage('文件还在上传中，请等上传完成后再打开');
  if (row.status !== 'ready' || row.expires_at <= now) {
    // 懒清理：过期了顺手删（不阻塞响应）。对象删失败时记录必须留下，
    // 否则对象成无主孤儿——留着记录，定时清理会重试（与 cron 同语义）
    waitUntil((async () => {
      try { await env.FILES.delete(row.r2_key); }
      catch { return; }
      // M11：正式键可能有残留临时对象，顺手删（失败不影响主语义）
      const stagingKey = stagingKeyForFinal(row.r2_key);
      if (stagingKey) { try { await env.FILES.delete(stagingKey); } catch { /* 定时清理/生命周期兜底 */ } }
      try { await run(env, 'DELETE FROM files WHERE id = ?', id); } catch { /* 下次再清 */ }
    })());
    return gonePage('这个文件已经过期被删除了');
  }
  if (row.max_downloads !== null && row.downloads >= row.max_downloads) {
    // 次数已用完：不立即删——已领到直链的人可能还在下载，当场删对象会
    // 把他们的下载掐断。改为把有效期收紧到「已签发直链的最长寿命」，
    // 到点后由过期清理（懒清理 + 定时清理）统一删除
    const cap = Math.min(row.expires_at, now + PRESIGN_GET_TTL_SEC);
    if (cap < row.expires_at) {
      waitUntil(run(env, 'UPDATE files SET expires_at = ? WHERE id = ?', cap, id).catch(() => {}));
    }
    return gonePage('这个链接的下载次数已用完');
  }

  const encrypted = row.mime === E2E_MIME;
  const qs = new URL(request.url).searchParams;
  const claim = qs.get('claim') === '1';
  if (encrypted && !claim) return decryptPage(); // 只看页不计数、不发链
  if (!encrypted && qs.get('dl') !== '1') return landingPage(row, now); // 落地页不计数，点下载才计
  let signed;
  try {
    // 直链有效期不超过分享的剩余有效期（上限 PRESIGN_GET_TTL_SEC=5 分钟，
    // 文件只剩 2 分钟到期时直链就只给 2 分钟，不会比分享本身活得久）
    const ttl = Math.max(1, Math.min(PRESIGN_GET_TTL_SEC, row.expires_at - now));
    signed = await presignGet(env, row.r2_key, encrypted
      ? { contentType: 'application/octet-stream', filename: 'encrypted.bin', expiresSec: ttl }
      : { contentType: row.mime, filename: row.orig_name, expiresSec: ttl });
  } catch {
    return new Response('下载地址签发失败，请稍后再试', { status: 500, headers: { ...SECURITY_HEADERS } });
  }
  // 计次口径：任何 UA、任何被允许的方法（GET 与 HEAD）都必须先原子占位
  // 计数再发链。此前 HEAD 被豁免计数却照样 302 回直链，会用 HEAD 的人
  // （curl -I 即可从响应头拿到直链）能不耗次数反复新领直链，次数上限对
  // 这类人形同虚设——v1.1.5 起 HEAD 与 GET 同等计数。聊天软件的预览抓取
  // 同样计数后发链（C-1）。前端兼容性：本站前端从不拿 HEAD 打开 /d，
  // 下载都是用户点击的 GET，此改动不影响正常下载流程。
  // 不限次文件不再逐次写计数：每次打开都写一笔 D1 纯属浪费写额度，
  // downloads 对不限次文件没有展示/统计用途（见 C-35）。
  if (row.max_downloads !== null) {
    // 有次数上限：先原子占位（条件更新），抢到才放行，并发打开也不会超发。
    // 计数失败（数据库异常/结果读不到）时关门返回 503，不再 fail-open
    // 放行——否则计数形同虚设（v1.0 的回落逻辑会无条件 +1 后照样发链）
    let changed = null;
    try {
      const res = await run(env, 'UPDATE files SET downloads = downloads + 1 WHERE id = ? AND downloads < ?', id, row.max_downloads);
      changed = res && res.meta ? res.meta.changes : null;
    } catch { changed = null; }
    if (changed === 0) return gonePage('这个链接的下载次数已用完');
    if (changed === null) {
      return new Response('服务暂时不可用（计数失败），请稍后再试', { status: 503, headers: { 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
    }
  }
  if (encrypted) {
    // 领取密文直链（已在上面原子计数）：enc_meta 是加密的元数据串，
    // 只有带对密钥（链接 # 片段）的浏览器能解出原文件名等信息
    return json({ url: signed.url, enc_meta: row.orig_name, size: row.size_bytes, expires_at: row.expires_at });
  }
  return new Response(null, {
    status: 302,
    headers: { Location: signed.url, 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
  });
}
