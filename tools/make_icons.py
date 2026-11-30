# -*- coding: utf-8 -*-
"""生成扩展图标（B 站粉底 + 白色闸门锁）。用法：python tools/make_icons.py"""
import os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, '..', 'icons'))
os.makedirs(OUT, exist_ok=True)

BG = (251, 114, 153, 255)  # #FB7299
FG = (255, 255, 255, 255)
SS = 8  # 超采样倍数


def make(size):
    s = size * SS
    img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.22), fill=BG)

    # 锁体
    bw, bh = int(s * 0.46), int(s * 0.36)
    bx, by = (s - bw) // 2, int(s * 0.46)
    d.rounded_rectangle([bx, by, bx + bw, by + bh], radius=int(s * 0.07), fill=FG)

    # 锁梁（上半圆，两端落在锁体顶边）
    lw = max(1, int(s * 0.085))
    cx = s / 2
    rx, ry = s * 0.15, s * 0.10
    d.arc([cx - rx, by - 2 * ry, cx + rx, by], start=180, end=360, fill=FG, width=lw)

    # 锁孔
    kr = int(s * 0.052)
    kx, ky = s // 2, by + int(bh * 0.42)
    d.ellipse([kx - kr, ky - kr, kx + kr, ky + kr], fill=BG)
    d.rectangle([kx - kr // 2, ky, kx + kr // 2, ky + int(s * 0.10)], fill=BG)

    img.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, 'icon%d.png' % size))
    return os.path.join(OUT, 'icon%d.png' % size)


if __name__ == '__main__':
    for n in (16, 32, 48, 128):
        print(make(n))
