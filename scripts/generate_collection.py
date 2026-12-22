#!/usr/bin/env python3
"""Build the 420-piece Toke Pals collection.

Every token is a 1024x1024 sticker card: one painted pal mascot in front of
its hangout scene, graded in one of seven strain colours, with the Toke Pals
wordmark and a trait pill. One in five pals is a Holo.

  10 pals x 7 strains x 6 hangouts = 420 unique pal/strain/hangout triples.
  Holo finish: 84 pieces.  Token order cycles through the pals first, so
  neighbours in the Pal-dex look different.
"""
import base64
import hashlib
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, ROOT)
sys.path.insert(0, SCRIPTS)

import sticker_art as sa  # noqa: E402
from pals_data import HABITATS, PALS, STRAINS, VIBES  # noqa: E402

OUT_DIR = os.path.join(ROOT, "public", "collection")
DATA_FILE = os.path.join(ROOT, "collection", "collection.json")
TOTAL = 420
NAME = "Toke Pals"
UNIT = "TOKE"
TOKEN_PREFIX = "Toke Pal"
IMAGE_SIZE = 1024

STAT_KEYS = ("chill", "munchies", "giggles", "zoomies")
VIBE_BOOST = {
    "sleepy": {"chill": 2},
    "giggly": {"giggles": 2},
    "snacky": {"munchies": 2},
    "spacey": {"munchies": 1, "giggles": 1},
    "cozy": {"chill": 1, "giggles": 1},
    "hyped": {"zoomies": 2},
}


def _hash(token_id, salt):
    x = (token_id * 1103515245 + salt * 12345 + 7) & 0x7FFFFFFF
    x = ((x ^ (x >> 13)) * 1274126177) & 0x7FFFFFFF
    return (x >> 8) & 0xFFFF


def token_traits(token_id):
    """Map 1..420 to a unique (pal, strain, hangout) triple plus vibe and holo."""
    k = token_id - 1
    pal_i = k % len(PALS)
    q = k // len(PALS)
    strain_i = q % len(STRAINS)
    hangout_i = q // len(STRAINS)
    vibe_i = (token_id * 7 + 5) % len(VIBES)
    # Mix the last digit and the tens digit so holos land on every pal (8-9 each).
    holo = (token_id * 7 + (token_id // 10) * 3 + 2) % 5 == 0
    return pal_i, strain_i, hangout_i, vibe_i, holo


def token_stats(token_id, vibe_slug):
    stats = {}
    for salt, key in enumerate(STAT_KEYS):
        base = 2 + _hash(token_id, salt + 1) % 7
        stats[key] = min(10, base + VIBE_BOOST[vibe_slug].get(key, 0))
    return stats


def check_setup():
    triples = {token_traits(i)[:3] for i in range(1, TOTAL + 1)}
    assert len(triples) == TOTAL, "pal/strain/hangout triples must be unique"
    holos = sum(1 for i in range(1, TOTAL + 1) if token_traits(i)[4])
    assert holos == 84, f"expected 84 holos, got {holos}"
    for sp in PALS:
        cut = os.path.join(ROOT, "art_src", "pals_cut", f"{sp['slug']}.png")
        assert os.path.exists(cut), f"missing cutout for {sp['slug']} (run scripts/sticker_art.py cut)"
        assert len(sp["moves"]) == 3, f"{sp['slug']} needs 3 moves"


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(DATA_FILE), exist_ok=True)
    check_setup()

    tokens = []
    digests = set()
    for token_id in range(1, TOTAL + 1):
        pal_i, strain_i, hangout_i, vibe_i, holo = token_traits(token_id)
        sp = PALS[pal_i]
        strain = STRAINS[strain_i]
        hang_slug, hang_name, hang_hex, _ = HABITATS[hangout_i]
        vibe_slug, vibe_name, vibe_phrase = VIBES[vibe_i]
        finish = "Holo" if holo else "Standard"
        move = sp["moves"][(token_id + pal_i) % 3]
        stats = token_stats(token_id, vibe_slug)

        img = sa.render_card(pal_i, strain_i, hangout_i, holo, token_id, size=IMAGE_SIZE)
        path = os.path.join(OUT_DIR, f"{token_id:03d}.png")
        img.save(path)
        with open(path, "rb") as f:
            raw = f.read()
        digest = hashlib.sha256(raw).hexdigest()
        digests.add(digest)

        description = (
            f"{sp['blurb']} Right now it is {vibe_phrase} in the {hang_name}. "
            f"{strain[0]} strain, {finish.lower()} finish."
        )
        tokens.append({
            "id": token_id,
            "name": f"{TOKEN_PREFIX} #{token_id:03d}",
            "pal": sp["name"],
            "palSlug": sp["slug"],
            "strain": strain[0],
            "strainHex": strain[1],
            "hangout": hang_name,
            "hangoutSlug": hang_slug,
            "hangoutHex": hang_hex,
            "vibe": vibe_name,
            "vibeSlug": vibe_slug,
            "holo": holo,
            "finish": finish,
            "move": move,
            "stats": stats,
            "description": description,
            "image": f"/a/{token_id}.png",
            "imageFile": f"{token_id:03d}.png",
            "imageIntegrity": "sha256-" + base64.b64encode(hashlib.sha256(raw).digest()).decode("ascii"),
            "imageSha256": digest,
            "backgroundArc3": hang_hex.lstrip("#").upper(),
            "attributes": [
                {"trait_type": "Pal", "value": sp["name"]},
                {"trait_type": "Strain", "value": strain[0]},
                {"trait_type": "Hangout", "value": hang_name},
                {"trait_type": "Vibe", "value": vibe_name},
                {"trait_type": "Finish", "value": finish},
            ],
        })

    assert len(digests) == TOTAL, f"expected {TOTAL} unique images, got {len(digests)}"

    collection = {
        "name": NAME,
        "unitName": UNIT,
        "total": TOTAL,
        "width": IMAGE_SIZE,
        "height": IMAGE_SIZE,
        "description": (
            "Toke Pals is a set of 420 one-of-one sticker pals on Algorand. "
            "Ten hand-drawn stoner pals, seven strain colours and six hangouts, "
            "each with its own painted hangout scene and a chunky Toke Pals wordmark, "
            "and a holo foil finish on one in five. One pal per mint."
        ),
        "statKeys": [
            {"key": "chill", "label": "Chill"},
            {"key": "munchies", "label": "Munchies"},
            {"key": "giggles", "label": "Giggles"},
            {"key": "zoomies", "label": "Zoomies"},
        ],
        "pals": [
            {"slug": sp["slug"], "name": sp["name"], "description": sp["blurb"], "moves": sp["moves"]}
            for sp in PALS
        ],
        "strains": [{"name": s[0], "hex": s[1]} for s in STRAINS],
        "hangouts": [
            {"slug": h[0], "name": h[1], "hex": h[2], "description": h[3]} for h in HABITATS
        ],
        "vibes": [{"slug": v[0], "name": v[1], "description": v[2]} for v in VIBES],
        "tokens": tokens,
    }
    with open(DATA_FILE, "w") as f:
        json.dump(collection, f, indent=2)
        f.write("\n")

    print(f"wrote {TOTAL} images to {os.path.relpath(OUT_DIR, ROOT)}")
    print(f"wrote {os.path.relpath(DATA_FILE, ROOT)} ({len(digests)} unique images)")


if __name__ == "__main__":
    main()
