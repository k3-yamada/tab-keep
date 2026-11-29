#!/usr/bin/env python3
"""TabKeep のアイコン (16/32/48/128) を再生成する。

デザイン: 濃い藍色の角丸正方形に、白いブラウザウィンドウ枠とピン (画鋲)。
4倍解像度で描いてから縮小し、アンチエイリアスを効かせる。
使い方: python3 icons/generate_icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

INDIGO = (56, 58, 172, 255)
WHITE = (255, 255, 255, 255)
SS = 4  # supersampling


def draw(size: int) -> Image.Image:
    s = size * SS
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # 角丸の背景
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.18), fill=INDIGO)
    # ブラウザウィンドウ枠
    x0, y0, x1, y1 = int(s * 0.16), int(s * 0.20), int(s * 0.84), int(s * 0.84)
    lw = max(2, int(s * 0.055))
    d.rounded_rectangle([x0, y0, x1, y1], radius=int(s * 0.06), outline=WHITE, width=lw)
    d.line([(x0, int(s * 0.36)), (x1, int(s * 0.36))], fill=WHITE, width=lw)
    # ピン (丸 + 針)
    cx, cy, r = int(s * 0.50), int(s * 0.55), int(s * 0.11)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=WHITE)
    d.polygon([(cx - int(s * 0.045), cy + int(s * 0.07)),
               (cx + int(s * 0.045), cy + int(s * 0.07)),
               (cx, int(s * 0.76))], fill=WHITE)
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    out = Path(__file__).resolve().parent
    for size in (16, 32, 48, 128):
        path = out / f"icon{size}.png"
        draw(size).save(path)
        print("wrote", path)


if __name__ == "__main__":
    main()
