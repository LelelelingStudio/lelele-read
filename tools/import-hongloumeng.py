#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 gitbook-hongloumeng-master 的 md 原文转成了了了读的 JSON 书数据。

用法：
    python3 tools/import-hongloumeng.py [源目录]

源目录默认 ~/Documents/GitHub/lelele-read/gitbook-hongloumeng-master，
输出到 data/hongloumeng/（config.json + chapters/*.json）。

规则：
- 脂评本（ch/，80 回）与程高本（ch_cgb/，120 回）合成一本，两个 group。
- 脂评本的 ```(甲戌侧批：…)``` 批语拆成独立段落，包成「〔甲戌侧批：…〕」，
  阅读器按段首「〔」识别成小字注；导出的 TXT/EPUB 也是可读的括注。
- 每个章节文件放 10 回，避免单文件过大拖慢按需加载。
"""
import json
import os
import re
import sys

CHUNK = 10
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
    '~/Documents/GitHub/lelele-read/gitbook-hongloumeng-master')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'hongloumeng')

DIGITS = '零一二三四五六七八九'


def cn_num(n: int) -> str:
    """1..999 的中文数字（红楼梦最多 120 回）。"""
    if n < 10:
        return DIGITS[n]
    if n < 20:
        return '十' + (DIGITS[n % 10] if n % 10 else '')
    if n < 100:
        s = DIGITS[n // 10] + '十'
        return s + (DIGITS[n % 10] if n % 10 else '')
    h, rest = n // 100, n % 100
    s = DIGITS[h] + '百'
    if rest == 0:
        return s
    if rest < 10:
        return s + '零' + DIGITS[rest]
    if rest < 20:
        return s + '一十' + (DIGITS[rest % 10] if rest % 10 else '')
    return s + DIGITS[rest // 10] + '十' + (DIGITS[rest % 10] if rest % 10 else '')


COMMENT_RE = re.compile(r'```\((.*?)\)```', re.S)
MD_LINK_RE = re.compile(r'!?\[([^\]]*)\]\([^)]*\)')


def strip_markup(text: str) -> str:
    """原文里混着 GitBook 时代的 HTML 与 Markdown 标记，统一拆成纯文本行。"""
    text = re.sub(r'<br\s*/?>', '\n', text, flags=re.I)
    text = re.sub(r'</p\s*>', '\n', text, flags=re.I)
    text = re.sub(r'</?blockquote[^>]*>', '\n', text, flags=re.I)
    text = re.sub(r'<hr\s*/?>', '\n', text, flags=re.I)
    text = re.sub(r'<[^>]+>', '', text)
    text = MD_LINK_RE.sub(r'\1', text)
    text = text.replace('&nbsp;', ' ').replace('**', '')
    return text


def clean_lines(text: str, skip_title: str = ''):
    """把一章 md 正文切成段落，批语抽成独立段落。"""
    paras = []
    for raw in strip_markup(text).split('\n'):
        line = raw.rstrip()
        if not line.strip():
            continue
        if re.fullmatch(r'\s*-{3,}\s*', line):
            continue
        line = line.replace('\u3000', ' ').strip()
        line = re.sub(r'^#+\s*', '', line)          # 残留标题标记
        line = re.sub(r'^>\s?', '', line)            # 引用（诗词行）
        line = line.strip()
        if skip_title and line == skip_title:
            continue

        comments = []

        def grab(m):
            c = m.group(1).strip()
            comments.append(c)
            return ''

        body = COMMENT_RE.sub(grab, line)
        body = body.replace('`', '').strip()
        # 批语被摘走后会留下空格，收拾掉标点两侧的空白
        body = re.sub(r'\s+(?=[，。；：、！？）》”’])', '', body)
        body = re.sub(r'(?<=[（《“‘])\s+', '', body)
        body = re.sub(r'(?<=[，。；：、！？）》”’])\s+', '', body)
        body = re.sub(r'(?<=[\u4e00-\u9fff])\s(?=[\u4e00-\u9fff])', '', body)
        body = re.sub(r'\s{2,}', ' ', body).strip()
        if body:
            paras.append(body)
        if comments:
            # 同一句里的多条夹批合成一个段，避免一句话后面挂四五段一行批语
            paras.append(''.join('〔%s〕' % c for c in comments))
    return paras


def read_file(path: str):
    with open(path, encoding='utf-8') as f:
        return f.read()


def split_title(text: str):
    """返回 (标题, 正文)。标题行形如 '### 【第01回】 甄士隐…' 或 '### 第一回 甄士隐…'。"""
    lines = text.split('\n')
    title = ''
    for i, line in enumerate(lines):
        if line.startswith('#'):
            title = re.sub(r'^#+\s*', '', line).strip()
            lines = lines[i + 1:]
            break
    title = title.replace('【', '').replace('】', '')
    m = re.match(r'第0*(\d+)回', title)
    if m:
        title = '第%s回%s' % (cn_num(int(m.group(1))), title[m.end():])
    title = re.sub(r'\s+', '　', title.strip())
    return title, '\n'.join(lines)


def build(group_id, files):
    """files: [(标题, 正文)] → (chapters 索引条目, 写出的文件)"""
    entries, chunks = [], []
    for start in range(0, len(files), CHUNK):
        part = files[start:start + CHUNK]
        no = start // CHUNK + 1
        fname = '%s-%02d.json' % (group_id, no)
        chapters = []
        for offset, (title, body) in enumerate(part):
            chapters.append({'title': title, 'paragraphs': body})
            entries.append({
                'id': '%s-%d' % (group_id, start + offset + 1),
                'title_zh': title,
                'title_en': title,
                'file': 'chapters/' + fname,
                'index': offset,
                'group': group_id,
            })
        chunks.append((fname, {
            'id': 'hongloumeng-' + group_id,
            'title': '红楼梦 · ' + group_id,
            'chapters': chapters,
        }))
    return entries, chunks


def main():
    zp_dir = os.path.join(SRC, 'ch')
    cgb_dir = os.path.join(SRC, 'ch_cgb')
    if not (os.path.isdir(zp_dir) and os.path.isdir(cgb_dir)):
        sys.exit('源目录不对：%s' % SRC)

    zp_files = []
    # 脂评本前置：戚蓼生序、甲戌本凡例
    for extra, label in (('prologue.md', None), ('notes.md', None)):
        p = os.path.join(SRC, extra)
        if os.path.exists(p):
            title, body = split_title(read_file(p))
            if not title:
                title = '戚蓼生序' if extra.startswith('prologue') else '甲戌本凡例'
            zp_files.append((title, clean_lines(body, title)))

    for name in sorted(os.listdir(zp_dir)):
        if not name.endswith('.md'):
            continue
        title, body = split_title(read_file(os.path.join(zp_dir, name)))
        zp_files.append((title, clean_lines(body, title)))

    cgb_files = []
    for name in sorted(os.listdir(cgb_dir)):
        if not name.endswith('.md'):
            continue
        title, body = split_title(read_file(os.path.join(cgb_dir, name)))
        cgb_files.append((title, clean_lines(body, title)))

    zp_entries, zp_chunks = build('zhiping', zp_files)
    cgb_entries, cgb_chunks = build('chenggao', cgb_files)

    os.makedirs(os.path.join(OUT, 'chapters'), exist_ok=True)
    for fname, data in zp_chunks + cgb_chunks:
        with open(os.path.join(OUT, 'chapters', fname), 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, separators=(',', ':'))

    config = {
        'id': 'hongloumeng',
        'title_zh': '红楼梦',
        'title_en': 'Dream of the Red Chamber',
        'format': 'json',
        'groups': [
            {
                'id': 'zhiping',
                'title_zh': '脂评本（八十回）',
                'title_en': 'Zhiping edition (80 chapters)',
                'chapterIds': [e['id'] for e in zp_entries],
            },
            {
                'id': 'chenggao',
                'title_zh': '程高本（一百二十回）',
                'title_en': 'Cheng-Gao edition (120 chapters)',
                'chapterIds': [e['id'] for e in cgb_entries],
            },
        ],
        'chapters': zp_entries + cgb_entries,
    }
    with open(os.path.join(OUT, 'config.json'), 'w', encoding='utf-8') as f:
        json.dump(config, f, ensure_ascii=False, indent=1)

    print('脂评本 %d 回（含前置序文）· 程高本 %d 回 · 章节文件 %d 个'
          % (len(zp_files), len(cgb_files), len(zp_chunks) + len(cgb_chunks)))
    print('输出：', OUT)


if __name__ == '__main__':
    main()