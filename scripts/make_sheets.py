#!/usr/bin/env python3
"""Build preview sheets for Toke Pals into screenshots/."""
import json
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ART = os.path.join(ROOT, "public", "collection")
OUT = os.path.join(ROOT, "screenshots")
DATA = json.load(open(os.path.join(ROOT, "collection", "collection.json")))
TOKENS = DATA["tokens"]


def sheet(ids, cols, cell, path, bg=(27, 18, 60)):
    rows = (len(ids) + cols - 1) // cols
    img = Image.new("RGB", (cols * cell, rows * cell), bg)
    for i, tid in enumerate(ids):
        tile = Image.open(os.path.join(ART, f"{tid:03d}.png")).convert("RGB").resize((cell, cell), Image.LANCZOS)
        img.paste(tile, ((i % cols) * cell, (i // cols) * cell))
    img.save(path)
    print("wrote", os.path.relpath(path, ROOT), img.size)


def main():
    os.makedirs(OUT, exist_ok=True)
    # 10 pals: one per pal, mixed strains and hangouts
    pals = []
    for pal_i in range(10):
        pals.append(1 + pal_i + 10 * ((pal_i * 3) % 7) + 70 * (pal_i % 6))
    sheet(pals, 5, 320, os.path.join(OUT, "nugz-pals-sheet.png"))
    # 6 hangouts x 3 pals
    hang = []
    for h in range(6):
        for k in (0, 3, 7):
            hang.append(1 + k + 10 * ((h * 2 + k) % 7) + 70 * h)
    sheet(hang, 6, 256, os.path.join(OUT, "nugz-hangouts-sheet.png"))
    # 12 holo pieces
    holos = [t["id"] for t in TOKENS if t["holo"]][:12]
    sheet(holos, 6, 256, os.path.join(OUT, "nugz-holo-sheet.png"))
    # all 420
    sheet([t["id"] for t in TOKENS], 21, 64, os.path.join(OUT, "nugz-all-420.png"))


if __name__ == "__main__":
    main()
