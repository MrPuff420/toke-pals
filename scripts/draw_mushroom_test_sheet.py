#!/usr/bin/env python3
"""Draw the mushroom test sheet.

Outputs (under mushroom-test-sheet/):
  sheet.png          all 10 poses at 480x480 per tile, 5x2 grid
  caps.png           4 cap colors side by side in the wave pose
  01-....png         10 individual 480x480 PNGs
"""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
sys.path.insert(0, SCRIPTS)

from animal_poses import POSES  # noqa: E402
from draw_animal_test_sheets import (  # noqa: E402
    Sheet, canvas_rows, write_rgb_png, INK, MUTED, ACCENT,
)
from mushroom_species import Mushroom  # noqa: E402

OUT = os.path.join(ROOT, "mushroom-test-sheet")


def build_sheet(a, tiles480):
    tile, gap, margin, header, cap = 480, 20, 24, 104, 46
    cols, rows_n = 5, 2
    w = 2 * margin + cols * tile + (cols - 1) * gap
    h = header + rows_n * (tile + cap) + (rows_n - 1) * gap + margin
    s = Sheet(w, h)
    s.rect(0, 0, w, 10, a.CAP)
    s.text(margin, 22, "PIXEL MUSHROOM", INK, 5)
    s.text(margin + 2, 72, "TEN POSES - 480 X 480 PIXEL ART - 48 X 48 GRID X 10", MUTED, 2)
    chips = [a.CAP, a.CAPL, a.CAPD, a.O, a.D, a.K]
    for i, c in enumerate(chips):
        s.rect(w - margin - len(chips) * 34 + i * 34, 34, 26, 26, c)
    for i, (slug, name, fname, fn) in enumerate(POSES):
        col, row = i % cols, i // cols
        x = margin + col * (tile + gap)
        y = header + row * (tile + cap + gap)
        s.blit(x, y, tiles480[i])
        s.text(x + 4, y + tile + 10, "%02d %s" % (i + 1, name), INK, 3)
    s.save(os.path.join(OUT, "sheet.png"))


def build_caps(variants, wave_tiles):
    tile, gap, margin, header, cap_label = 480, 20, 24, 100, 56
    w = 2 * margin + len(variants) * tile + (len(variants) - 1) * gap
    h = header + tile + cap_label + margin
    s = Sheet(w, h)
    s.rect(0, 0, w, 10, ACCENT)
    s.text(margin, 20, "MUSHROOM CAP COLORS", INK, 5)
    s.text(margin + 2, 68, "FRIENDLY WAVE POSE - 480 X 480 PIXELS EACH", MUTED, 2)
    for i, a in enumerate(variants):
        x = margin + i * (tile + gap)
        s.blit(x, header, wave_tiles[i])
        s.text_center(x, header + tile + 14, tile, a.label, INK, 3)
    s.save(os.path.join(OUT, "caps.png"))


def main():
    os.makedirs(OUT, exist_ok=True)
    a = Mushroom()
    tiles480 = []
    for slug, name, fname, fn in POSES:
        cv, bg = fn(a)
        rows = canvas_rows(cv, 480)
        write_rgb_png(os.path.join(OUT, fname), 480, 480, rows)
        tiles480.append(rows)
        print("wrote", fname)
    build_sheet(a, tiles480)
    print("wrote sheet.png")

    variants = [
        a.variant("CLASSIC RED", (214, 74, 62), (246, 130, 106), (164, 48, 52)),
        a.variant("GOLDEN", (228, 156, 52), (250, 204, 108), (180, 112, 34)),
        a.variant("TEAL", (52, 140, 148), (112, 196, 194), (32, 100, 116)),
        a.variant("VIOLET", (134, 96, 178), (182, 150, 218), (96, 64, 138)),
    ]
    wave_tiles = []
    for v in variants:
        cv, bg = POSES[7][3](v)
        wave_tiles.append(canvas_rows(cv, 480))
    build_caps(variants, wave_tiles)
    print("wrote caps.png")


if __name__ == "__main__":
    main()
