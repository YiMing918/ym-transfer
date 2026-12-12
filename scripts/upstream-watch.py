#!/usr/bin/env python3
"""上游感知管线（每周 GitHub Actions 自动跑，不依赖 AI/人工）：
查 .github/upstream-watch.json 里列的口径来源/同类仓库最新动态（pushed_at +
最新 Release 标签），与 .github/upstream-state.json 基线对账；有变化就开/更新
一个 upstream-watch 标签 Issue 留痕（协议级变化不能机械自动合并，必须有人/AI
看过再跟进——留痕就是防静默过期），并把基线更新提交回仓库。
首次运行只建基线不开 Issue。查不到的上游记为 unknown、不覆盖旧基线（失败留痕
在日志，下一轮自动重试）。"""
import datetime
import json
import os
import subprocess
import sys
import urllib.request
import urllib.error

CONFIG = '.github/upstream-watch.json'
STATE = '.github/upstream-state.json'


def gh_api(path):
    req = urllib.request.Request('https://api.github.com' + path,
                                 headers={'Accept': 'application/vnd.github+json',
                                          'User-Agent': 'upstream-watch'})
    token = os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN')
    if token:
        req.add_header('Authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode('utf-8', 'replace'))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def probe(repo):
    info = gh_api(f'/repos/{repo}')
    if not info:
        return None
    rel = gh_api(f'/repos/{repo}/releases/latest')
    return {
        'pushed_at': info.get('pushed_at', ''),
        'release': (rel or {}).get('tag_name', '') if isinstance(rel, dict) else '',
        'archived': bool(info.get('archived')),
    }


def main():
    with open(CONFIG, encoding='utf-8') as f:
        watch = json.load(f)['repos']
    state = {}
    if os.path.exists(STATE):
        with open(STATE, encoding='utf-8') as f:
            state = json.load(f)
    first_run = not state
    changes, failed = [], []
    new_state = dict(state)
    for entry in watch:
        repo = entry['repo']
        try:
            cur = probe(repo)
        except Exception as e:
            failed.append(f'{repo}（{type(e).__name__}）')
            continue
        if cur is None:
            failed.append(f'{repo}（仓库不存在或已改名）')
            continue
        old = state.get(repo)
        if old and old != cur:
            changes.append(
                f"- **{repo}**（{entry.get('why','')}）："
                f"pushed_at {old.get('pushed_at','?')} → {cur['pushed_at']}"
                + (f"，Release {old.get('release') or '无'} → {cur['release'] or '无'}" if old.get('release') != cur['release'] else '')
                + ('，⚠️ 已被作者归档' if cur['archived'] and not old.get('archived') else ''))
        new_state[repo] = cur
    new_state['_checked_at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(STATE, 'w', encoding='utf-8') as f:
        json.dump(new_state, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write('\n')
    print(f'checked={len(watch)} changes={len(changes)} failed={len(failed)} first_run={first_run}')
    for c in changes:
        print(c)
    if failed:
        print('查询失败（保留旧基线，下轮重试）：' + '、'.join(failed))
    if changes and not first_run and os.environ.get('GITHUB_ACTIONS'):
        body = ('上游口径来源有新动态（每周自动感知管线留痕）：\n\n' + '\n'.join(changes) +
                '\n\n处理口径：协议/接口级变化不能机械自动合并，请人工或 AI 对照新版核对本站口径，'
                '需要跟进的改完关本 Issue；确认与本站无关的直接关。基线已自动更新，同一变化不会重复报。')
        # 已有 open 的同标签 Issue 就评论追加，没有就新建
        listed = subprocess.run(['gh', 'issue', 'list', '--label', 'upstream-watch',
                                 '--state', 'open', '--json', 'number', '--limit', '1'],
                                capture_output=True, text=True)
        num = None
        try:
            arr = json.loads(listed.stdout or '[]')
            if arr:
                num = arr[0]['number']
        except Exception:
            pass
        if num:
            subprocess.run(['gh', 'issue', 'comment', str(num), '--body', body], check=False)
        else:
            subprocess.run(['gh', 'issue', 'create', '--title', '上游有新动态待核对（自动感知）',
                            '--label', 'upstream-watch', '--body', body], check=False)
    return 0


if __name__ == '__main__':
    sys.exit(main())
