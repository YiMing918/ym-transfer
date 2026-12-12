// api/upload-part.js — 分片上传（断点续传，v1.3.0）
// 大文件（>32MiB）与端到端加密文件走 S3 Multipart：浏览器逐片（16MiB）直传 R2，
// 中断后凭本机保存的 uploadId 查已传分片、只补缺片，不用从头再传。
// 所有动作都要带建单时发的删除令牌验所有权（与 upload-complete 同口径），
// 且记录必须还是 pending；分片合并后仍走原 upload-complete 验大小再转正，
// 24 小时销毁 / 最多下载 3 次 / 总盘与单文件上限口径全不变。

import { json, fail, readJson, nowSec, hitRateLimit, tokenHashMatches } from '../_lib/http.js';
import { first } from '../_lib/db.js';
import { presignPart, s3CreateMultipart, s3ListParts, s3CompleteMultipart, s3AbortMultipart } from '../_lib/r2sign.js';
import { UPLOAD_URL_TTL_SEC, PENDING_TTL_SEC, PART_SIZE_BYTES } from '../_lib/consts.js';

const MAX_PART_BYTES = 64 * 1024 * 1024; // 单片封顶（前端固定 16MiB，留余量防异常声明）

function validUploadId(v) {
  return typeof v === 'string' && v.length >= 1 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'POST') return fail('method_not_allowed', '只支持 POST', 405);
  let body;
  try { body = await readJson(request); } catch (e) { return fail(e.code || 'bad_request', e.message, e.status || 400); }
  if (!body || typeof body !== 'object') return fail('bad_request', '请求体不合法', 400);
  const id = String(body.id || '');
  if (!/^[0-9a-f]{32}$/.test(id)) return fail('bad_id', '链接 ID 不合法', 400);
  const action = String(body.action || '');

  // 限流：5GiB 按 16MiB 分片约 320 片 + 签名/查询/重试，600 次/小时绰绰有余
  const rl = await hitRateLimit(env, request, 'part', 600);
  if (rl === false) return fail('rate_limited', '操作太频繁，请稍后再试', 429);
  if (rl === null) return fail('rate_limit_failed', '服务暂时不可用（限流计数失败），请稍后再试', 503);

  const row = await first(env, 'SELECT * FROM files WHERE id = ?', id);
  if (!row) return fail('not_found', '找不到这个上传', 404);
  if (!row.delete_token_hash) return fail('forbidden', '这个上传没有删除令牌，不能分片续传，请重新上传', 403);
  const given = typeof body.delete_token === 'string' ? body.delete_token : '';
  if (!(await tokenHashMatches(given, row.delete_token_hash))) {
    return fail('forbidden', '删除令牌不对，无法操作这个上传', 403);
  }
  if (row.status !== 'pending') return fail('bad_status', '这个上传已失效', 410);
  if (nowSec() - row.created_at > PENDING_TTL_SEC) return fail('expired', '这个上传已过期，请重新上传', 410);

  try {
    if (action === 'start') {
      const uploadId = await s3CreateMultipart(env, row.r2_key, row.mime);
      return json({ upload_id: uploadId, part_size: PART_SIZE_BYTES });
    }
    if (!validUploadId(body.upload_id)) return fail('bad_upload_id', '分片上传 ID 不合法', 400);
    const uploadId = body.upload_id;
    if (action === 'sign') {
      const partNumber = body.part_number;
      const partSize = body.part_size;
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) return fail('bad_part', '分片编号不合法', 400);
      if (!Number.isInteger(partSize) || partSize < 1 || partSize > MAX_PART_BYTES) return fail('bad_part', '分片大小不合法', 400);
      const signed = await presignPart(env, row.r2_key, uploadId, partNumber, partSize, UPLOAD_URL_TTL_SEC);
      return json({ upload_url: signed.url, expires_in: signed.expires_in });
    }
    if (action === 'list') {
      const parts = await s3ListParts(env, row.r2_key, uploadId);
      return json({ parts });
    }
    if (action === 'complete') {
      const parts = body.parts;
      if (!Array.isArray(parts) || !parts.length || parts.length > 10000) return fail('bad_parts', '分片清单不合法', 400);
      const sorted = [...parts].sort((a, b) => a.part_number - b.part_number);
      for (let i = 0; i < sorted.length; i++) {
        const p = sorted[i];
        if (!p || p.part_number !== i + 1 || typeof p.etag !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(p.etag.replace(/^"|"$/g, ''))) {
          return fail('bad_parts', '分片清单不完整或不合法，请续传补齐后再确认', 400);
        }
        p.etag = p.etag.replace(/^"|"$/g, '');
      }
      await s3CompleteMultipart(env, row.r2_key, uploadId, sorted);
      return json({ merged: sorted.length });
    }
    if (action === 'abort') {
      await s3AbortMultipart(env, row.r2_key, uploadId);
      return json({ aborted: true });
    }
    return fail('bad_action', '不支持的操作', 400);
  } catch (e) {
    console.error('upload-part failed:', e);
    return fail('part_failed', '分片操作失败，请稍后重试续传（已传的分片不会丢）', 502);
  }
}
