#!/usr/bin/env python3
"""Crop a Higgsfield button sheet (row of 5 circles) into per-face PNGs.

Usage: python3 crop_sheet.py <sheet.png> [outdir]
Detects circle bands via column projection against the corner background color,
center-crops each to a square with margin, saves act_<face>_full.png + 120px act_<face>.png.
Face order is fixed (see PROMPT.txt) — verify the sheet visually before running.
"""
import os
import sys
from PIL import Image
import numpy as np

NAMES = ["idle", "send", "stop", "steer", "queue"]

def main():
    src = sys.argv[1] if len(sys.argv) > 1 else "btn_sheet_v1.png"
    outdir = sys.argv[2] if len(sys.argv) > 2 else "."
    os.makedirs(outdir, exist_ok=True)
    im = Image.open(src).convert("RGB")
    a = np.asarray(im)
    bg = a[5, 5].astype(int)                      # corner pixel = background
    dist = np.abs(a.astype(int) - bg).sum(axis=2)
    mask = dist > 60

    cols = mask.any(axis=0)                       # per-column foreground presence
    bands, start = [], None
    for i, v in enumerate(cols):
        if v and start is None:
            start = i
        elif not v and start is not None:
            bands.append((start, i)); start = None
    if start is not None:
        bands.append((start, len(cols)))
    print("bands:", len(bands), bands)
    assert len(bands) == 5, "expected exactly 5 circles — verify the sheet before trusting crops"

    for (x0, x1), name in zip(bands, NAMES):
        sub = mask[:, x0:x1]
        rows = np.where(sub.any(axis=1))[0]
        y0, y1 = int(rows.min()), int(rows.max())
        cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
        half = max(x1 - x0, y1 - y0) // 2 + 6     # circle radius + small margin
        crop = im.crop((cx - half, cy - half, cx + half, cy + half))
        crop.save(f"{outdir}/act_{name}_full.png")
        crop.resize((120, 120), Image.LANCZOS).save(f"{outdir}/act_{name}.png")
        print(name, "bbox", (x0, y0, x1, y1), "-> saved")

if __name__ == "__main__":
    main()
