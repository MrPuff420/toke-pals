#!/usr/bin/env python3
"""Draw test sheets for the red panda, fox, frog and penguin candidates.

Outputs (under animal-test-sheet/):
  overview.png                 all 4 animals x 10 poses at 240px per tile
  lineup.png                   the 4 animals side by side in the wave pose
  <animal>/sheet.png           one sheet of 10 poses at 480x480 per tile
  <animal>/01-....png          40 individual 480x480 PNGs
"""
import os
import struct
import sys
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
sys.path.insert(0, SCRIPTS)

from animal_art import W, H  # noqa: E402
from animal_species import RedPanda, Fox, Frog, Penguin  # noqa: E402
from animal_poses import POSES  # noqa: E402

OUT = os.path.join(ROOT, "animal-test-sheet")

PAGE = (247, 243, 234)
INK = (48, 36, 32)
MUTED = (124, 106, 96)
ACCENT = (198, 86, 50)
FRAME = (212, 200, 182)

FONT = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
    "J": ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
    "/": ["00001", "00001", "00010", "00100", "01000", "10000", "10000"],
    " ": ["00000"] * 7,
}


def canvas_rows(cv, cell):
    """Rasterise a 48x48 canvas to PNG scanline bytes at cell x cell."""
    s = cell // W
    rows = []
    for y in range(H):
        row = bytearray()
        for x in range(W):
            r, g, b = cv.px[y][x]
            row.extend(bytes((r, g, b)) * s)
        rb = bytes(row)
        rows.extend([rb] * s)
    return rows


def write_rgb_png(path, w, h, rows):
    raw = b"".join(b"\x00" + bytes(r) for r in rows)

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 6))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


class Sheet:
    def __init__(self, w, h, bg=PAGE):
        self.w = w
        self.h = h
        self.rows = [bytearray(bytes(bg) * w) for _ in range(h)]

    def rect(self, x, y, w, h, c):
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x1 <= x0 or y1 <= y0:
            return
        line = bytes(c) * (x1 - x0)
        for yy in range(y0, y1):
            self.rows[yy][x0 * 3:x1 * 3] = line

    def blit(self, x, y, rows):
        for i, row in enumerate(rows):
            yy = y + i
            if 0 <= yy < self.h:
                self.rows[yy][x * 3:x * 3 + len(row)] = row

    def frame(self, x, y, w, h, c=FRAME, t=3):
        self.rect(x - t, y - t, w + 2 * t, t, c)
        self.rect(x - t, y + h, w + 2 * t, t, c)
        self.rect(x - t, y, t, h, c)
        self.rect(x + w, y, t, h, c)

    def text_width(self, text, scale=2, tracking=1):
        return len(text) * (5 + tracking) * scale - tracking * scale

    def text(self, x, y, text, color=INK, scale=2, tracking=1):
        cx = x
        for ch in text.upper():
            glyph = FONT.get(ch, FONT[" "])
            for gy, line in enumerate(glyph):
                for gx, bit in enumerate(line):
                    if bit == "1":
                        self.rect(cx + gx * scale, y + gy * scale, scale, scale, color)
            cx += (5 + tracking) * scale

    def text_center(self, x, y, w, text, color=INK, scale=2, tracking=1):
        self.text(x + (w - self.text_width(text, scale, tracking)) // 2, y,
                  text, color, scale, tracking)

    def save(self, path):
        write_rgb_png(path, self.w, self.h, [bytes(r) for r in self.rows])


def build_overview(species, tiles):
    tile, gap, label_w, left, header, colhead = 240, 12, 140, 20, 106, 34
    grid_x = left + label_w
    w = grid_x + 10 * tile + 9 * gap + left
    h = header + colhead + 4 * tile + 3 * gap + 24
    s = Sheet(w, h)
    s.rect(0, 0, w, 10, ACCENT)
    s.text(left, 22, "PIXEL ANIMAL TEST SHEET", INK, 4)
    s.text(left + 2, 64, "PICK ONE - 4 ANIMALS - 10 POSES EACH - 480 X 480 PIXELS", MUTED, 2)
    cols = ["01 ACORN", "02 SCOUT", "03 STUMP", "04 LEAP", "05 SCARF",
            "06 DREAMER", "07 CLIMBER", "08 WAVE", "09 RAIN", "10 MUSHROOM"]
    for i, label in enumerate(cols):
        x = grid_x + i * (tile + gap)
        s.text_center(x, header + 8, tile, label, INK, 2)
    for r, a in enumerate(species):
        y0 = header + colhead + r * (tile + gap)
        name_y = y0 + tile // 2 - 24
        s.text(left, name_y, a.label, INK, 2)
        chips = [a.O, a.C, a.D, a.K]
        for i, c in enumerate(chips):
            s.rect(left + i * 26, name_y + 26, 20, 20, c)
        for i in range(10):
            x = grid_x + i * (tile + gap)
            s.frame(x, y0, tile, tile)
            s.blit(x, y0, tiles[a.kind][i])
    s.save(os.path.join(OUT, "overview.png"))


def build_animal_sheet(a, tiles480):
    tile, gap, margin, header, cap = 480, 20, 24, 104, 46
    cols, rows_n = 5, 2
    w = 2 * margin + cols * tile + (cols - 1) * gap
    h = header + rows_n * (tile + cap) + (rows_n - 1) * gap + margin
    s = Sheet(w, h)
    s.rect(0, 0, w, 10, a.O)
    s.text(margin, 22, a.label, INK, 5)
    s.text(margin + 2, 72, "TEN POSES - 480 X 480 PIXEL ART - 48 X 48 GRID X 10", MUTED, 2)
    for i, c in enumerate([a.O, a.L, a.C, a.D, a.K]):
        s.rect(w - margin - 5 * 34 + i * 34, 34, 26, 26, c)
    for i, (slug, name, fname, fn) in enumerate(POSES):
        col, row = i % cols, i // cols
        x = margin + col * (tile + gap)
        y = header + row * (tile + cap + gap)
        s.blit(x, y, tiles480[i])
        s.text(x + 4, y + tile + 10, "%02d %s" % (i + 1, name), INK, 3)
    s.save(os.path.join(OUT, a.kind_slug if hasattr(a, "kind_slug") else a.kind, "sheet.png"))


def build_lineup(species, tiles480):
    tile, gap, margin, header, cap = 480, 20, 24, 100, 56
    w = 2 * margin + 4 * tile + 3 * gap
    h = header + tile + cap + margin
    s = Sheet(w, h)
    s.rect(0, 0, w, 10, ACCENT)
    s.text(margin, 20, "PICK YOUR ANIMAL", INK, 5)
    s.text(margin + 2, 68, "FRIENDLY WAVE POSE - 480 X 480 PIXELS EACH", MUTED, 2)
    for i, a in enumerate(species):
        x = margin + i * (tile + gap)
        s.blit(x, header, tiles480[a.kind][7])
        s.text_center(x, header + tile + 14, tile, a.label, INK, 3)
    s.save(os.path.join(OUT, "lineup.png"))


SLUGS = {"redpanda": "red-panda", "fox": "fox", "frog": "frog", "penguin": "penguin"}


def main():
    os.makedirs(OUT, exist_ok=True)
    species = [RedPanda(), Fox(), Frog(), Penguin()]
    tiles240, tiles480 = {}, {}
    for a in species:
        slug = SLUGS[a.kind]
        a.kind_slug = slug
        folder = os.path.join(OUT, slug)
        os.makedirs(folder, exist_ok=True)
        tiles240[a.kind], tiles480[a.kind] = [], []
        for pslug, name, fname, fn in POSES:
            cv, bg = fn(a)
            r480 = canvas_rows(cv, 480)
            write_rgb_png(os.path.join(folder, fname), 480, 480, r480)
            tiles480[a.kind].append(r480)
            tiles240[a.kind].append(canvas_rows(cv, 240))
        build_animal_sheet(a, tiles480[a.kind])
        print("wrote", os.path.join(slug, "sheet.png"), "+ 10 PNGs")
    build_overview(species, tiles240)
    print("wrote overview.png")
    build_lineup(species, tiles480)
    print("wrote lineup.png")


if __name__ == "__main__":
    main()
