"""Draws the toolbar icons (a teal "!!" badge) as PNGs, with no dependencies.

Run with: python3 scripts/make-icons.py
"""
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(__file__), "..", "extension", "icons")
TEAL = (38, 194, 163)
WHITE = (255, 255, 255)
SS = 4  # supersampling factor per axis


def inside_rounded_rect(x, y, size, radius):
    cx = min(max(x, radius), size - radius)
    cy = min(max(y, radius), size - radius)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2


def inside_mark(x, y, size):
    # Two exclamation marks: a tapered bar and a round dot each.
    u = x / size
    v = y / size
    for cx in (0.36, 0.64):
        top, bottom = 0.18, 0.62
        if top <= v <= bottom:
            t = (v - top) / (bottom - top)
            half = 0.085 - 0.03 * t
            if abs(u - cx) <= half:
                return True
        if (u - cx) ** 2 + (v - 0.77) ** 2 <= 0.075 ** 2:
            return True
    return False


def render(size):
    radius = size * 0.22
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG filter: none
        for px in range(size):
            bg = mark = 0
            for sy in range(SS):
                for sx in range(SS):
                    x = px + (sx + 0.5) / SS
                    y = py + (sy + 0.5) / SS
                    if inside_rounded_rect(x, y, size, radius):
                        bg += 1
                        if inside_mark(x, y, size):
                            mark += 1
            n = SS * SS
            if bg == 0:
                row += bytes((0, 0, 0, 0))
                continue
            f = mark / bg
            rgb = [round(TEAL[i] * (1 - f) + WHITE[i] * f) for i in range(3)]
            row += bytes((*rgb, round(255 * bg / n)))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(kind, data):
        c = struct.pack(">I", len(data)) + kind + data
        return c + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


os.makedirs(OUT, exist_ok=True)
for size in (16, 32, 48, 128):
    with open(os.path.join(OUT, f"icon{size}.png"), "wb") as fh:
        fh.write(render(size))
    print(f"icons/icon{size}.png")
