#!/usr/bin/env python3
"""RepoHub 아이콘 생성기 — 실행: python3 tools/make-icons.py"""
from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "icons"
ICONS.mkdir(exist_ok=True)

START = (99, 102, 241)   # indigo-500
END = (168, 85, 247)     # purple-500
SS = 3                   # supersampling


def gradient(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            px[x, y] = tuple(int(START[i] + (END[i] - START[i]) * t) for i in range(3))
    return img


def rounded_mask(size: int, radius_ratio: float) -> Image.Image:
    mask = Image.new("L", (size * SS, size * SS), 0)
    d = ImageDraw.Draw(mask)
    r = int(size * SS * radius_ratio)
    d.rounded_rectangle((0, 0, size * SS - 1, size * SS - 1), radius=r, fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def _brush(d: ImageDraw.ImageDraw, points, width: float, fill) -> None:
    """점들을 따라 원을 찍어 매끄러운 굵은 선을 만든다 (조인트 아티팩트 없음)."""
    r = width / 2.0
    for (x, y) in points:
        d.ellipse((x - r, y - r, x + r, y + r), fill=fill)


def draw_glyph(img: Image.Image) -> None:
    """깃 브랜치: 세로 줄기 + 오른쪽으로 갈라지는 브랜치 (3개 노드)."""
    size = img.size[0]
    s = size * SS
    layer = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    white = (255, 255, 255, 255)
    stroke = s * 0.062
    r = s * 0.098

    ax, ay = s * 0.315, s * 0.285
    bx, by = s * 0.315, s * 0.735
    cx, cy = s * 0.685, s * 0.615

    # 줄기
    stem = []
    steps = 160
    for i in range(steps + 1):
        t = i / steps
        stem.append((ax, ay + (by - ay) * t))
    _brush(d, stem, stroke, white)

    # 분기 곡선 (3차 베지어)
    p0 = (ax, s * 0.44)
    p1 = (ax, s * 0.60)
    p2 = (s * 0.50, cy)
    p3 = (cx - r * 0.4, cy)
    curve = []
    for i in range(241):
        t = i / 240
        x = (1 - t) ** 3 * p0[0] + 3 * (1 - t) ** 2 * t * p1[0] + 3 * (1 - t) * t ** 2 * p2[0] + t ** 3 * p3[0]
        y = (1 - t) ** 3 * p0[1] + 3 * (1 - t) ** 2 * t * p1[1] + 3 * (1 - t) * t ** 2 * p2[1] + t ** 3 * p3[1]
        curve.append((x, y))
    _brush(d, curve, stroke, white)

    for (nx, ny) in [(ax, ay), (bx, by), (cx, cy)]:
        d.ellipse((nx - r, ny - r, nx + r, ny + r), fill=white)

    layer = layer.resize((size, size), Image.LANCZOS)
    img.paste(layer, (0, 0), layer)


def build(size: int, maskable: bool = False) -> Image.Image:
    img = gradient(size * SS).resize((size, size), Image.LANCZOS).convert("RGBA")
    if maskable:
        draw_glyph(img)  # 배경 꽉 채움 (maskable 40% 안전영역 안에 글리프)
        return img
    base = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas = img.resize((size, size), Image.LANCZOS)
    base.paste(canvas, (0, 0), rounded_mask(size, 0.27))
    draw_glyph(base)
    return base


def main() -> None:
    for size in (192, 512):
        build(size).save(ICONS / f"icon-{size}.png")
    build(512, maskable=True).save(ICONS / "icon-maskable-512.png")
    build(180).save(ICONS / "apple-touch-icon.png")
    build(32).save(ICONS / "favicon-32.png")
    print("icons written to", ICONS)


if __name__ == "__main__":
    main()
