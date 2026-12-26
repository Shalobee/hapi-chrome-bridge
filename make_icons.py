#!/usr/bin/env python3
"""Generate extension icons (16/48/128): a bridge glyph — two nodes joined by an arc."""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent / "extension" / "icons"
OUT.mkdir(parents=True, exist_ok=True)


def make(size: int) -> Image.Image:
    ss = 4  # supersample
    S = size * ss
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # rounded square, deep blue
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=(28, 36, 64, 255))
    # two nodes
    r = int(S * 0.14)
    left = (int(S * 0.28), int(S * 0.68))
    right = (int(S * 0.72), int(S * 0.32))
    # connecting arc (quadratic, control point above midpoint)
    cx, cy = (left[0] + right[0]) // 2, int(S * 0.20)
    pts = []
    for i in range(21):
        t = i / 20
        x = (1 - t) ** 2 * left[0] + 2 * (1 - t) * t * cx + t ** 2 * right[0]
        y = (1 - t) ** 2 * left[1] + 2 * (1 - t) * t * cy + t ** 2 * right[1]
        pts.append((x, y))
    d.line(pts, fill=(120, 145, 255, 255), width=max(2, int(S * 0.05)), joint="curve")
    d.ellipse([left[0] - r, left[1] - r, left[0] + r, left[1] + r], fill=(100, 140, 255, 255))
    d.ellipse([right[0] - r, right[1] - r, right[0] + r, right[1] + r], fill=(80, 220, 160, 255))
    return img.resize((size, size), Image.LANCZOS)


for s in (16, 48, 128):
    make(s).save(OUT / f"icon{s}.png")
    print("wrote", OUT / f"icon{s}.png")
