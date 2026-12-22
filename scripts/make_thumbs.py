"""Small 160x160 JPEG thumbnails of the 420 card art files.

Used by the Sticker Book and the game's card picker so the page does not
have to load 420 full 1024x1024 PNGs. Output: public/thumbs/NNN.jpg.
"""
import os
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "public", "collection")
OUT = os.path.join(ROOT, "public", "thumbs")
SIZE = 160

os.makedirs(OUT, exist_ok=True)
count = 0
for token_id in range(1, 421):
    name = f"{token_id:03d}.png"
    src = os.path.join(SRC, name)
    if not os.path.exists(src):
        raise SystemExit(f"missing art: {src}")
    im = Image.open(src).convert("RGB").resize((SIZE, SIZE), Image.LANCZOS)
    im.save(os.path.join(OUT, f"{token_id:03d}.jpg"), "JPEG", quality=80, optimize=True, progressive=True)
    count += 1
print(f"wrote {count} thumbs to {OUT}")
