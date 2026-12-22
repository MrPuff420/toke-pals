"""Shared drawing helpers for the animal test sheets.

The animals use the same 48x48 pixel grid and 10x upscale as make_squirrels.py.
Scenes and props come from make_squirrels.py so the style stays the same.
"""
import math
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from make_squirrels import (  # noqa: E402
    Canvas, draw_leaf, draw_flower, draw_rain, draw_z,
)

W = H = 48
EYE = (30, 20, 16)
WHITE = (255, 255, 255)
EYE2 = (140, 104, 88)
MOUTH = (104, 44, 44)
TONGUE = (240, 128, 120)

# Scene props (same values as make_squirrels.py)
A = (164, 98, 44)
AL = (210, 144, 76)
G = (88, 60, 38)
GL = (124, 90, 58)
BARK = (152, 100, 62)
BARKD = (120, 78, 48)
BARKL = (180, 128, 84)
WOOD = (230, 190, 134)
RING = (196, 150, 96)
GR = (92, 156, 104)
GRL = (140, 196, 140)
RED = (214, 64, 64)
REDL = (246, 124, 108)
REDD = (170, 44, 50)
MUS = (222, 84, 72)
MUSL = (244, 128, 108)
MUSD = (186, 60, 60)
OL = (104, 44, 44)
MOON = (252, 240, 190)
ZC = (238, 244, 255)
LF = (98, 172, 108)
LFD = (64, 128, 86)
LFL = (158, 212, 148)
LVN = (210, 235, 168)
STEM = (96, 120, 60)
RAIN = (124, 170, 226)
RAINL = (176, 206, 244)
FLW = (250, 204, 90)


def sample_spline(pts, steps=8):
    """Catmull-Rom samples of (x, y, r) points, returns a list of (x, y, r)."""
    P = [pts[0]] + list(pts) + [pts[-1]]
    out = []
    for i in range(1, len(P) - 2):
        p0, p1, p2, p3 = P[i - 1], P[i], P[i + 1], P[i + 2]
        for s in range(steps):
            t = s / steps
            vals = []
            for k in range(3):
                vals.append(0.5 * (
                    2 * p1[k]
                    + (-p0[k] + p2[k]) * t
                    + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t * t
                    + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t * t * t
                ))
            out.append(tuple(vals))
    out.append(tuple(pts[-1]))
    return out


def banded_tail(cv, pts, edge_color, bands, steps=9):
    """Draw a thick bushy tail. bands = [(end_fraction, color), ...]."""
    S = sample_spline(pts, steps)
    for (x, y, r) in S:
        cv.disc(x, y, r + 0.8, edge_color)
    lens = [0.0]
    for i in range(1, len(S)):
        lens.append(lens[-1] + math.hypot(S[i][0] - S[i - 1][0], S[i][1] - S[i - 1][1]))
    total = lens[-1] or 1.0
    for (x, y, r), length in zip(S, lens):
        frac = length / total
        col = bands[-1][1]
        for end, c in bands:
            if frac <= end:
                col = c
                break
        cv.disc(x, y, max(0.9, r - 0.15), col)


def draw_closed_eye(cv, ex, ey, r, color):
    """A small closed-eye arc, curved like a smile."""
    cv.spline([(ex - r, ey, 0.8), (ex, ey + r * 0.65, 0.8), (ex + r, ey, 0.8)],
              color, steps=6)


def draw_acorn(cv, x, y, sx=1.0, sy=1.0):
    """Acorn centred near (x, y), size scaled around the original 7.8, 35.4."""
    cv.ellipse(x, y, 3.8 * sx, 4.3 * sy, A)
    cv.ellipse(x - 1.0 * sx, y - 0.6 * sy, 1.5 * sx, 2.0 * sy, AL)
    cv.ellipse(x, y - 3.8 * sy, 4.5 * sx, 2.1 * sy, G)
    cv.disc(x - 1.6 * sx, y - 4.4 * sy, 1.0, GL)
    cv.disc(x, y - 6.1 * sy, 1.0, G)


def draw_stump(cv):
    cv.poly([(9.0, 44.8), (10.2, 28.6), (10.8, 26.8), (27.2, 26.8), (27.8, 28.6),
             (29.0, 44.8)], BARK)
    cv.ellipse(9.8, 44.0, 2.4, 2.0, BARK)
    cv.ellipse(28.2, 44.0, 2.4, 2.0, BARK)
    for s in (
        [(11.7, 30.4, 0.9), (11.9, 37, 1.0), (11.7, 43, 0.9)],
        [(15.6, 31.2, 1.1), (16.0, 37, 1.2), (15.6, 43, 1.1)],
        [(20.2, 31.4, 1.0), (20.6, 37, 1.1), (20.2, 43, 1.0)],
        [(24.8, 31.0, 1.1), (25.2, 37, 1.2), (24.8, 43, 1.1)],
    ):
        cv.spline(s, BARKD, steps=10)
    cv.spline([(13.5, 32, 0.8), (13.7, 37, 0.9), (13.5, 42, 0.8)], BARKL, steps=10)
    cv.disc(22.6, 36.6, 1.9, BARKD)
    cv.disc(22.6, 36.6, 0.8, BARK)
    cv.ellipse(19.0, 27.2, 8.8, 3.0, WOOD)
    cv.ellipse(19.0, 27.2, 5.6, 1.7, RING)
    cv.ellipse(19.0, 27.2, 2.6, 0.8, WOOD)


def draw_trunk(cv):
    cv.poly([(5, 0), (17.5, 0), (17.5, 48), (5, 48)], BARK)
    cv.spline([(6.4, 1, 0.8), (6.6, 15, 0.9), (6.4, 30, 0.9), (6.6, 44, 0.8)], BARKL, steps=10)
    for s in (
        [(8.2, 2, 1.0), (8.5, 14, 1.1), (8.2, 26, 1.1), (8.5, 38, 1.1), (8.2, 46, 1.0)],
        [(12.2, 4, 1.0), (11.8, 16, 1.1), (12.2, 30, 1.1), (11.8, 42, 1.0)],
        [(15.4, 1, 1.0), (15.8, 12, 1.1), (15.4, 24, 1.1), (15.8, 36, 1.1), (15.4, 46, 1.0)],
    ):
        cv.spline(s, BARKD, steps=10)
    cv.disc(11.0, 36.0, 2.0, BARKD)
    cv.disc(11.0, 36.0, 0.9, BARK)


def draw_mushroom(cv, cap=MUS, cap_l=MUSL, cap_d=MUSD,
                  stem=(251, 226, 180), stem_d=(233, 194, 140)):
    cv.poly([(20.2, 47.6), (20.8, 39.0), (27.6, 39.0), (28.2, 47.6)], stem)
    cv.spline([(26.4, 43.0, 1.0), (26.8, 45.4, 1.0), (27.0, 47.2, 0.9)], stem_d, steps=8)
    cv.ellipse(24, 34.0, 17.2, 8.6, cap)
    cv.spline([(11.5, 29.2, 1.4), (15.5, 27.4, 1.5), (20.5, 26.2, 1.4)], cap_l, steps=10)
    cv.spline([(10.5, 40.2, 1.2), (16, 41.4, 1.3), (24, 41.8, 1.3), (32, 41.2, 1.3),
               (37.4, 39.3, 1.2)], cap_d, steps=10)
    for dx, dy, r in ((11.8, 31.8, 1.9), (34.0, 30.8, 2.0), (27.0, 37.8, 1.8),
                      (10.4, 37.2, 1.4), (37.4, 35.6, 1.5)):
        cv.disc(dx, dy, r, WHITE)


def draw_leaf_umbrella(cv):
    cv.spline([(35.4, 6.5, 0.9), (34.4, 12.0, 0.9), (33.4, 17.5, 0.9), (32.4, 22.0, 0.9),
               (31.9, 25.0, 0.9)], STEM, steps=10)
    cv.ellipse(20.5, 5.2, 17.0, 4.6, LF, ang=math.radians(-4))
    cv.spline([(8, 7.2, 1.2), (13, 8.2, 1.3), (18, 8.7, 1.3), (23, 8.5, 1.3),
               (28, 7.9, 1.2), (32, 6.6, 1.1)], LFD, steps=10)
    cv.spline([(9, 4.0, 1.0), (14, 2.8, 1.2), (20.5, 2.1, 1.3), (27, 2.3, 1.2),
               (33, 3.4, 1.0)], LFL, steps=10)
    cv.spline([(5.0, 5.8, 0.6), (12, 4.8, 0.7), (20.5, 4.4, 0.7), (29, 4.4, 0.7),
               (36.0, 5.2, 0.6)], LVN, steps=10)
    for v in ([(13, 4.8, 0.55), (10.6, 6.6, 0.55)], [(20.5, 4.4, 0.55), (18.2, 6.8, 0.55)],
              [(20.5, 4.4, 0.55), (23.0, 6.8, 0.55)], [(28.6, 4.4, 0.55), (31.2, 6.4, 0.55)]):
        cv.spline(v, LFL, steps=6)
