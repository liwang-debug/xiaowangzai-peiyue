from pathlib import Path
import hashlib
import re
import json
import os
import shutil
import zipfile

def sync_hot(source):
    """固定目录和曾经作为更新源的本地目录共享同一份已校验热更新。"""
    source=Path(source).resolve()
    root=Path(__file__).resolve().parent/'dist'
    root.mkdir(exist_ok=True)
    match=re.fullmatch(r'AX-Suno-Premiere-(\d+\.\d+\.\d+)-hot\.zip',source.name)
    if not match or not source.is_relative_to(root.resolve()):
        raise ValueError('只接受项目 dist 下的热更新包')
    with zipfile.ZipFile(source) as z:
        if z.testzip() or json.loads(z.read('bundle.json'))['version']!=match[1]:
            raise ValueError('热更新包校验失败')
    data=source.read_bytes()
    digest=hashlib.sha256(data).hexdigest()
    # 兼容已选过的历史目录，后续不再创建按版本命名的热更新目录。
    for folder in [root]+[root/f'preview-1.5.{n}' for n in range(33,39)]:
        if not folder.is_dir() or folder.resolve()!=folder or folder.is_symlink():
            continue
        target=folder/source.name
        if target.resolve()!=target:
            raise ValueError('更新路径异常')
        if not target.exists():
            # Windows 同目录 rename 不覆盖同名文件，避免扫描到未写完的 zip。
            tmp=target.with_suffix('.zip.'+digest[:12]+'.partial')
            with tmp.open('xb') as f:
                f.write(data)
            tmp.rename(target)
        if hashlib.sha256(target.read_bytes()).hexdigest()!=digest:
            raise ValueError(f'同名热更新内容不同，保留原文件 {target}')
        print('[OK]',target)

def sync_backend(source):
    """后台包也放进各更新目录，面板热更新时才能一起换。用硬链接，不多占空间。"""
    source=Path(source).resolve()
    root=Path(__file__).resolve().parent/'dist'
    for folder in [root]+[root/f'preview-1.5.{n}' for n in range(33,39)]:
        target=folder/source.name
        if not folder.is_dir() or folder.resolve()!=folder or folder.is_symlink() or target==source:
            continue
        if target.exists():
            if target.stat().st_size!=source.stat().st_size:
                raise ValueError(f'同名后台包内容不同，保留原文件 {target}')
        else:
            try: os.link(source,target)
            except OSError: shutil.copy2(source,target)
        print('[OK]',target)
