"""Mushroom drawing kit for the 10-pose mushroom test sheet.

The mushroom has no ears or tail. A wide spotted cap sits on a cream stem
head, and the body, arms and feet use the cream stem colors. The cap colors
(CAP, CAPL, CAPD) can be swapped to make other cap variants.
"""
import math

from animal_art import draw_closed_eye, EYE, WHITE, MOUTH, TONGUE
from animal_species import Species


class Mushroom(Species):
    kind = "mushroom"
    label = "MUSHROOM"
    has_tail = False

    # Stem colors. The shared poses use O for the body, C for the belly.
    O = (246, 224, 188)
    L = (255, 242, 216)
    D = (208, 176, 138)
    C = (255, 247, 228)
    CS = (228, 202, 166)
    K = (66, 42, 36)
    P = (244, 150, 132)
    EYE = (40, 26, 22)
    WHITE = WHITE

    # Cap colors
    CAP = (214, 74, 62)
    CAPL = (246, 130, 106)
    CAPD = (164, 48, 52)
    SPOT = (255, 246, 226)

    arm_color = O
    chips = [CAP, CAPL, CAPD, O, K]

    # Spot offsets on the cap, relative to the head center and radius.
    SPOTS = [(-0.86, -0.58, 0.17), (0.86, -0.54, 0.15), (0.04, -0.92, 0.19),
             (-0.30, -0.44, 0.11), (0.46, -0.76, 0.12)]

    def variant(self, label, cap, cap_l, cap_d):
        """Return a copy of this mushroom with a different cap palette."""
        a = Mushroom()
        a.label = label
        a.CAP, a.CAPL, a.CAPD = cap, cap_l, cap_d
        a.chips = [cap, cap_l, cap_d, a.O, a.K]
        return a

    # ----- cap -----
    def _cap(self, cv, cx, cy, r, facing=0):
        ox = -facing * 0.03 * r
        cv.ellipse(cx + ox, cy - 0.70 * r, 1.40 * r, 0.70 * r, self.CAPD)
        cv.ellipse(cx + ox, cy - 0.78 * r, 1.36 * r, 0.62 * r, self.CAP)
        cv.ellipse(cx - 0.74 * r, cy - 0.96 * r, 0.30 * r, 0.09 * r, self.CAPL,
                   ang=math.radians(-32))
        for dx, dy, rr in self.SPOTS:
            cv.disc(cx + dx * r, cy + dy * r, rr * r, self.SPOT)

    # ----- head, front view -----
    def head_front_base(self, cv, cx, cy, r=8.6, ear_scale=1.0):
        cv.ellipse(cx, cy + 0.06 * r, 0.82 * r, 0.88 * r, self.O)
        cv.ellipse(cx, cy + 0.62 * r, 0.58 * r, 0.30 * r, self.C)
        self._cap(cv, cx, cy, r)

    def head_front_detail(self, cv, cx, cy, r=8.6, eyes="open", mouth="smile", ear_scale=1.0):
        ey = cy + 0.34 * r
        for side in (-1, 1):
            ex = cx + side * r * 0.44
            if eyes == "closed":
                draw_closed_eye(cv, ex, ey + 0.4, 2.1, self.K)
            else:
                cv.eye(ex, ey, 2.1)
        ny = cy + r * 0.44
        cv.disc(cx, ny, 1.15, self.K)
        my = cy + r * 0.68
        if mouth == "open":
            cv.ellipse(cx, my + 0.7, 2.0, 1.4, MOUTH)
            cv.disc(cx, my + 1.4, 0.9, TONGUE)
        else:
            # Small smile for both the open-eyed and sleeping face.
            cv.set(round(cx) - 1, round(my), self.K)
            cv.set(round(cx), round(my) + 1, self.K)
            cv.set(round(cx) + 1, round(my), self.K)
        for side in (-1, 1):
            cv.disc(cx + side * r * 0.52, cy + r * 0.56, 1.4, self.P)

    # ----- head, side view -----
    def head_side_base(self, cv, hx, hy, r=8.4, facing=-1):
        f = facing
        cv.ellipse(hx + f * 0.10 * r, hy + 0.14 * r, 0.82 * r, 0.86 * r, self.O)
        cv.ellipse(hx + f * 0.40 * r, hy + 0.58 * r, 0.48 * r, 0.32 * r, self.C)
        self._cap(cv, hx, hy, r, f)

    def head_side_detail(self, cv, hx, hy, r=8.4, facing=-1, eyes="open", mouth="smile"):
        f = facing
        ex = hx + f * r * 0.30
        ey = hy + r * 0.36
        if eyes == "closed":
            draw_closed_eye(cv, ex, ey + 0.4, 2.0, self.K)
        else:
            cv.eye(ex, ey, 2.0)
        nx = hx + f * r * 0.68
        ny = hy + r * 0.68
        cv.disc(nx, ny, 1.15, self.K)
        my = ny + 1.2
        if mouth == "open":
            cv.ellipse(nx - f * 1.2, my + 0.5, 1.7, 0.95, MOUTH)
            cv.disc(nx - f * 1.0, my + 0.9, 0.75, TONGUE)
        elif mouth == "sleep":
            cv.set(round(nx - f * 1.0), round(my + 0.2), self.K)
            cv.set(round(nx - f * 1.8), round(my + 0.9), self.K)
            cv.set(round(nx - f * 2.6), round(my + 0.2), self.K)
        else:
            cv.spline([(nx - f * 0.1, my, 0.55), (nx - f * 1.3, my + 0.7, 0.55),
                       (nx - f * 2.5, my, 0.55)], self.K, steps=5)
        cv.disc(nx - f * r * 0.52, ny + 0.10 * r, 1.2, self.P)

    # ----- limbs -----
    def foot(self, cv, x, y, rx, ry, ang=0.0):
        cv.ellipse(x, y, rx, ry, self.D, ang=ang)
        cv.ellipse(x - rx * 0.08, y - ry * 0.24, rx * 0.58, ry * 0.5, self.L, ang=ang)

    def paw(self, cv, x, y, r=2.2):
        cv.ellipse(x, y, r * 1.08, r * 1.0, self.D)
        cv.ellipse(x - r * 0.25, y - r * 0.25, r * 0.45, r * 0.38, self.L)

    def tucked_paw(self, cv, x, y):
        cv.ellipse(x, y, 2.9, 2.0, self.D)
        cv.ellipse(x - 0.4, y - 0.3, 1.3, 0.85, self.L)

    def sleep_ball(self, cv):
        cv.ellipse(24, 30.0, 11.8, 9.6, self.O)
        cv.ellipse(27.6, 24.6, 5.6, 2.8, self.L)
        cv.ellipse(24, 34.6, 8.8, 4.2, self.CS)
        cv.ellipse(30.0, 37.0, 4.0, 2.6, self.D)
        cv.ellipse(21.2, 38.0, 3.4, 2.2, self.D)
