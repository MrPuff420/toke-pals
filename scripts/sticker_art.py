#!/usr/bin/env python3
"""Sticker-style Toke Pals art.

The ten pals are painted mascots (art_src/pals_raw/*.jpg). This module cuts
each one out, grades a painted hangout scene (art_src/hangouts/*.jpg) in the
strain colour and lays the pal on top with dots, sparkles, the chunky Toke
Pals wordmark and a trait pill.

  python3 scripts/sticker_art.py cut      -> art_src/pals_cut/<slug>.png
  python3 scripts/sticker_art.py preview  -> screenshots/nugz-pals-preview.png
                                             screenshots/nugz-sticker-card.png
"""
import math
import os
import random
import sys
from collections import deque

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPTS)

from pals_data import HABITATS, PALS, STRAINS  # noqa: E402

RAW_DIR = os.path.join(ROOT, "art_src", "pals_raw")
CUT_DIR = os.path.join(ROOT, "art_src", "pals_cut")
SCENE_DIR = os.path.join(ROOT, "art_src", "hangouts")
FONT_DIR = os.path.join(SCRIPTS, "fonts")

RAW_FILES = {
    "budling": "02-bud.jpg",
    "doobie-dog": "01-dog.jpg",
    "bong-buddy": "03-bong.jpg",
    "gummy-bear": "04-gummy.jpg",
    "pizza-pal": "05-pizza.jpg",
    "shroomie": "06-shroom.jpg",
    "blunt-buddy": "07-blunt.jpg",
    "munchies-mug": "08-mug.jpg",
    "puff-cloud": "09-cloud.jpg",
    "lil-lighter": "10-lighter.jpg",
}

LIME = (198, 242, 90)
PURPLE = (166, 107, 255)
CREAM = (255, 246, 227)
ORANGE = (240, 140, 56)
INK = (24, 12, 46)
DEEP = (7, 4, 16)
NEIGHBOURS = ((1, 0), (-1, 0), (0, 1), (0, -1))


def mix(a, b, t):
    return tuple(int(round(a[i] * (1 - t) + b[i] * t)) for i in range(3))


# ------------------------------------------------------------------ cut out
def _keep_components(small, min_area):
    """Boolean mask of connected 4-neighbour regions with area >= min_area."""
    h, w = small.shape
    seen = np.zeros((h, w), dtype=bool)
    keep = np.zeros((h, w), dtype=bool)
    for y in range(h):
        for x in range(w):
            if not small[y, x] or seen[y, x]:
                continue
            seen[y, x] = True
            q = deque([(y, x)])
            comp = [(y, x)]
            while q:
                cy, cx = q.popleft()
                for dy, dx in NEIGHBOURS:
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < h and 0 <= nx < w and small[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        q.append((ny, nx))
                        comp.append((ny, nx))
            if len(comp) >= min_area:
                for cy, cx in comp:
                    keep[cy, cx] = True
    return keep


def _fill_holes(mask):
    """Return the mask with every gap enclosed by it filled in."""
    h, w = mask.shape
    outside = np.zeros((h, w), dtype=bool)
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            if not mask[y, x] and not outside[y, x]:
                outside[y, x] = True
                q.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if not mask[y, x] and not outside[y, x]:
                outside[y, x] = True
                q.append((y, x))
    while q:
        cy, cx = q.popleft()
        for dy, dx in NEIGHBOURS:
            ny, nx = cy + dy, cx + dx
            if 0 <= ny < h and 0 <= nx < w and not mask[ny, nx] and not outside[ny, nx]:
                outside[ny, nx] = True
                q.append((ny, nx))
    return ~outside


def cutout(path):
    """Return an RGBA sticker cut from a black-background painting."""
    im = Image.open(path).convert("RGB")
    w, h = im.size
    lum = np.asarray(im).max(axis=2)
    mask = lum > 14
    # Label components at 384 px to stay fast, keep sparkles and the body.
    small = Image.fromarray((mask * 255).astype("uint8")).resize((384, 384), Image.BOX)
    keep = _keep_components(np.asarray(small) > 60, 5)
    keep_full = np.asarray(
        Image.fromarray((keep * 255).astype("uint8")).resize((w, h), Image.BILINEAR)
    ) > 40
    # Keep the soft anti-aliased rim that touches the kept body.
    rim = mask & keep_full
    grown = np.asarray(
        Image.fromarray((rim * 255).astype("uint8")).filter(ImageFilter.MaxFilter(5))
    ) > 0
    # Dark pixels inside the sticker (eye pupils, ink lines) are art, not background.
    final = _fill_holes(rim | (mask & grown))
    alpha = Image.fromarray((final * 255).astype("uint8")).filter(ImageFilter.GaussianBlur(0.8))
    out = im.convert("RGBA")
    out.putalpha(alpha)
    x0, y0, x1, y1 = out.getbbox()
    pad = 10
    return out.crop((max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)))


def cut_all():
    os.makedirs(CUT_DIR, exist_ok=True)
    for slug, fname in RAW_FILES.items():
        img = cutout(os.path.join(RAW_DIR, fname))
        path = os.path.join(CUT_DIR, f"{slug}.png")
        img.save(path)
        print(f"{slug}: {img.size[0]}x{img.size[1]} -> {os.path.relpath(path, ROOT)}")


_PAL_CACHE = {}


def load_pal(slug):
    if slug not in _PAL_CACHE:
        _PAL_CACHE[slug] = Image.open(os.path.join(CUT_DIR, f"{slug}.png")).convert("RGBA")
    return _PAL_CACHE[slug]


# ------------------------------------------------------------------ shapes
def _star_polygon(cx, cy, r, inner=0.32):
    pts = []
    for i in range(8):
        a = math.radians(i * 45 - 90)
        rr = r if i % 2 == 0 else r * inner
        pts.append((cx + math.cos(a) * rr, cy + math.sin(a) * rr))
    return pts


def _scatter(rng, count, x_lo, x_hi, y_lo, y_hi, accept=lambda x, y: True):
    """Seeded points in [0, 1] space that pass the accept test."""
    pts = []
    while len(pts) < count:
        x, y = rng.uniform(x_lo, x_hi), rng.uniform(y_lo, y_hi)
        if accept(x, y):
            pts.append((x, y))
    return pts


# ------------------------------------------------------------------ backdrop
_BASE_CACHE = {}
_SCENE_CACHE = {}
_WORD_CACHE = {}
_FONT_CACHE = {}


def _font(name, px):
    key = (name, px)
    if key not in _FONT_CACHE:
        _FONT_CACHE[key] = ImageFont.truetype(os.path.join(FONT_DIR, name), px)
    return _FONT_CACHE[key]


def _load_scene(hangout_i, size):
    slug = HABITATS[hangout_i][0]
    key = (slug, size)
    if key not in _SCENE_CACHE:
        path = os.path.join(SCENE_DIR, f"{slug}.jpg")
        _SCENE_CACHE[key] = Image.open(path).convert("RGB").resize((size, size), Image.LANCZOS)
    return _SCENE_CACHE[key]


def _gradient_map(img, stops):
    """Map the scene luminance through a colour ramp."""
    a = np.asarray(img).astype(np.float32)
    lum = (a[..., 0] * 0.299 + a[..., 1] * 0.587 + a[..., 2] * 0.114) / 255.0
    out = np.zeros_like(a)
    for i in range(len(stops) - 1):
        p0, c0 = stops[i]
        p1, c1 = stops[i + 1]
        f = np.clip((lum - p0) / max(p1 - p0, 1e-6), 0.0, 1.0)
        m = lum >= p0
        if i < len(stops) - 2:
            m = m & (lum <= p1)
        for k in range(3):
            out[..., k] = np.where(m, c0[k] + (c1[k] - c0[k]) * f, out[..., k])
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


def _backdrop_base(hangout_i, strain_i, size):
    """Cached hangout scene graded in the strain colour."""
    key = (hangout_i, strain_i, size)
    if key in _BASE_CACHE:
        return _BASE_CACHE[key]
    _, _, A, B, C, _, _ = STRAINS[strain_i]
    scene = _load_scene(hangout_i, size)
    stops = [
        (0.0, (10, 5, 24)),
        (0.22, mix(B, (10, 5, 24), 0.35)),
        (0.52, A),
        (0.78, C),
        (1.0, mix(C, (255, 255, 255), 0.60)),
    ]
    # Gradient map by brightness, then a multiply pass that pulls the hue to the strain.
    graded = _gradient_map(scene, stops)
    tinted = ImageChops.multiply(scene, Image.new("RGB", (size, size), mix(A, (255, 255, 255), 0.35)))
    tinted = ImageChops.add(tinted, Image.new("RGB", (size, size), tuple(c // 6 for c in B)))
    base = Image.blend(Image.blend(scene, tinted, 0.55), graded, 0.60)

    # Soft dark pocket behind the pal and a dark band behind the wordmark.
    shade = Image.new("L", (size, size), 0)
    sd = ImageDraw.Draw(shade)
    cx, cy = size * 0.5, size * 0.50
    for i in range(6, 0, -1):
        rad = size * (0.16 + 0.055 * i)
        sd.ellipse((cx - rad, cy - rad * 1.08, cx + rad, cy + rad * 1.08), fill=int(46 - i * 5))
    shade = shade.filter(ImageFilter.GaussianBlur(size * 0.05))
    ramp = np.clip((np.linspace(0.0, 1.0, size) - 0.76) / 0.24, 0.0, 1.0) ** 1.4 * 175.0
    band = Image.fromarray(np.repeat(ramp[:, None], size, axis=1).astype("uint8"), "L")
    shade = ImageChops.lighter(shade, band).filter(ImageFilter.GaussianBlur(size * 0.012))
    base = Image.composite(Image.new("RGB", (size, size), (8, 4, 20)), base, shade)

    # Faint strain glow in the air above the pal.
    glow = Image.new("RGB", (size, size), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    r, g, b = A
    for i in range(10, 0, -1):
        rad = size * (0.05 + 0.05 * i)
        k = (i / 10.0) ** 2.2 * 0.16
        gd.ellipse((size * 0.5 - rad, size * 0.42 - rad, size * 0.5 + rad, size * 0.42 + rad),
                   fill=(int(r * k), int(g * k), int(b * k)))
    glow = glow.filter(ImageFilter.GaussianBlur(size * 0.04))
    base = ImageChops.add(base, glow)

    _BASE_CACHE[key] = base
    return base


def make_backdrop(hangout_i, strain_i, seed, size=1024, holo=False):
    """Backdrop for one card: graded hangout scene plus seeded dots and sparkles."""
    rng = random.Random(seed)
    strain_rgb = STRAINS[strain_i][2]
    base = _backdrop_base(hangout_i, strain_i, size).copy()
    top = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    td = ImageDraw.Draw(top)

    palette = [strain_rgb, LIME, ORANGE, PURPLE, CREAM]
    dots = _scatter(rng, 14, 0.03, 0.97, 0.03, 0.97,
                    lambda x, y: not (0.26 < x < 0.74 and 0.10 < y < 0.86))
    for x, y in dots:
        rad = rng.uniform(0.005, 0.012) * size
        col = palette[rng.randrange(len(palette))]
        td.ellipse((x * size - rad, y * size - rad, x * size + rad, y * size + rad), fill=col + (235,))

    star_cols = [CREAM, LIME, (255, 240, 150), (255, 150, 210)]
    stars = _scatter(rng, 5, 0.05, 0.95, 0.05, 0.80, lambda x, y: not (0.24 < x < 0.76))
    for x, y in stars:
        rad = rng.uniform(0.014, 0.026) * size
        td.polygon(_star_polygon(x * size, y * size, rad), fill=star_cols[rng.randrange(4)] + (245,))

    if holo:
        pastel = [(255, 160, 220), (150, 232, 255), (255, 240, 150), (190, 255, 190)]
        for _ in range(14):
            x = rng.uniform(0.04, 0.96) * size
            y = rng.uniform(0.04, 0.86) * size
            rad = rng.uniform(0.010, 0.028) * size
            td.polygon(_star_polygon(x, y, rad), fill=pastel[rng.randrange(4)] + (250,))
    return Image.alpha_composite(base.convert("RGBA"), top).convert("RGB")


# ------------------------------------------------------------------ text
def _sticker_text(canvas, x, baseline, parts, font, outer_w, inner_w):
    """Draw chunky text with a white inner stroke and a dark outer stroke."""
    d = ImageDraw.Draw(canvas)
    for width, col in ((outer_w, INK), (inner_w, (255, 255, 255))):
        cx = x
        for text, _ in parts:
            d.text((cx, baseline), text, font=font, fill=col, anchor="ls",
                   stroke_width=width, stroke_fill=col)
            cx += d.textlength(text, font=font)
    cx = x
    for text, col in parts:
        d.text((cx, baseline), text, font=font, fill=col, anchor="ls")
        cx += d.textlength(text, font=font)


def _wordmark_layer(size):
    if size in _WORD_CACHE:
        return _WORD_CACHE[size]
    parts = (("Toke ", LIME), ("Pals", PURPLE))
    font = _font("TitanOne.ttf", int(size * 0.142))
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    tw = d.textlength("".join(t for t, _ in parts), font=font)
    _sticker_text(layer, (size - tw) / 2, size * 0.885, parts, font,
                  outer_w=max(6, int(size * 0.016)), inner_w=max(3, int(size * 0.008)))
    layer = layer.rotate(-2.5, resample=Image.BICUBIC, center=(size / 2, size * 0.82))
    _WORD_CACHE[size] = layer
    return layer


def _pill(canvas, size, text):
    font = _font("Bangers.ttf", int(size * 0.038))
    d = ImageDraw.Draw(canvas)
    pad_x = size * 0.052
    h = size * 0.070
    w = d.textlength(text, font=font) + pad_x * 2
    x0 = (size - w) / 2
    y0 = size * 0.912
    d.rounded_rectangle((x0, y0, x0 + w, y0 + h), radius=h / 2, fill=(16, 9, 36, 235),
                        outline=ORANGE, width=max(2, int(size * 0.004)))
    d.text((size / 2, y0 + h / 2), text, font=font, fill=CREAM, anchor="mm")
    # Little leaf dots at both ends.
    rr = size * 0.006
    for dx in (x0 + h * 0.45, x0 + w - h * 0.45):
        d.ellipse((dx - rr, y0 + h / 2 - rr, dx + rr, y0 + h / 2 + rr), fill=LIME)


# ------------------------------------------------------------------ card
def render_card(pal_i, strain_i, hangout_i, holo, seed, size=1024):
    """Return one square sticker-style card as a PIL RGB image."""
    strain_name, _, A, _, _, _, _ = STRAINS[strain_i]
    hang_slug, hang_name = HABITATS[hangout_i][:2]
    pal = PALS[pal_i]

    card = make_backdrop(hangout_i, strain_i, seed, size, holo=holo).convert("RGBA")

    pal_img = load_pal(pal["slug"])
    scale = size * 0.635 / pal_img.size[1]
    if pal_img.size[0] * scale > size * 0.80:
        scale = size * 0.80 / pal_img.size[0]
    pw, ph = max(1, int(pal_img.size[0] * scale)), max(1, int(pal_img.size[1] * scale))
    pal_img = pal_img.resize((pw, ph), Image.LANCZOS)
    px = (size - pw) // 2
    py = int(size * 0.845) - ph

    # Soft dark ground shadow under the sticker.
    sh = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(sh).ellipse(
        (px + pw * 0.16, py + ph - size * 0.030, px + pw * 0.84, py + ph + size * 0.045),
        fill=(0, 0, 0, 170))
    card = Image.alpha_composite(card, sh.filter(ImageFilter.GaussianBlur(size * 0.018)))
    card.alpha_composite(pal_img, (px, py))

    if holo:
        # Pastel rainbow foil sheen across the sticker.
        sheen = Image.new("RGBA", (pw, ph), (0, 0, 0, 0))
        sd = ImageDraw.Draw(sheen)
        step = max(6, int(size * 0.018))
        for i in range(-ph, pw + ph, step):
            t = (i + ph) / (pw + ph)
            col = tuple(int(135 + 120 * (0.5 + 0.5 * math.sin(t * 7.5 + k * 2.09))) for k in range(3))
            band = abs(math.sin(i * 0.034 + seed * 0.7))
            sd.line((i, 0, i + ph, ph), fill=col + (int(30 + 78 * band),), width=step + 1)
        sheen.putalpha(ImageChops.multiply(sheen.split()[3], pal_img.split()[3]))
        card.alpha_composite(sheen, (px, py))
        # Rainbow sparkles popping off the edges.
        hl = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        hd = ImageDraw.Draw(hl)
        hcols = [(255, 150, 215), (140, 230, 255), (255, 240, 140), (180, 255, 180)]
        spots = [(px + pw * 0.08, py + ph * 0.20), (px + pw * 0.92, py + ph * 0.16),
                 (px + pw * 0.04, py + ph * 0.62), (px + pw * 0.96, py + ph * 0.58),
                 (px + pw * 0.24, py + ph * 0.03), (px + pw * 0.78, py + ph * 0.05)]
        for i, (sx, sy) in enumerate(spots):
            r = size * (0.032 if i % 2 == 0 else 0.024)
            hd.polygon(_star_polygon(sx, sy, r * 1.24), fill=INK + (235,))
            hd.polygon(_star_polygon(sx, sy, r), fill=hcols[i % 4] + (255,))
        card.alpha_composite(hl)

    card.alpha_composite(_wordmark_layer(size))
    _pill(card, size, f"{pal['name'].upper()}  ·  {strain_name.upper()}  ·  {hang_name.upper()}")
    return card.convert("RGB")


def preview():
    from generate_collection import token_traits

    ids = [1, 82, 163, 244, 325, 406, 47, 78, 179, 280]
    cell = 420
    sheet = Image.new("RGB", (cell * 5, cell * 2), DEEP)
    for k, tid in enumerate(ids):
        pal_i, strain_i, hangout_i, _, holo = token_traits(tid)
        sheet.paste(render_card(pal_i, strain_i, hangout_i, holo, tid, size=cell),
                    ((k % 5) * cell, (k // 5) * cell))
    out1 = os.path.join(ROOT, "screenshots", "nugz-pals-preview.png")
    sheet.save(out1)
    print("wrote", os.path.relpath(out1, ROOT))

    tid = 82  # Doobie Dog, Purple Haze, Star Van
    pal_i, strain_i, hangout_i, _, holo = token_traits(tid)
    out2 = os.path.join(ROOT, "screenshots", "nugz-sticker-card.png")
    render_card(pal_i, strain_i, hangout_i, holo, tid, size=1024).save(out2)
    print("wrote", os.path.relpath(out2, ROOT))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "preview"
    if cmd == "cut":
        cut_all()
    elif cmd == "preview":
        preview()
    else:
        raise SystemExit("usage: sticker_art.py [cut|preview]")
