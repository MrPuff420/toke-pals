"""Species drawing kits for red panda, fox, frog and penguin.

Each kit knows how to draw its own tail, head, face, limbs and paws. The pose
functions in animal_poses.py place those parts in the same 10 layouts as the
Pixel Squirrels set.
"""
from animal_art import (
    banded_tail, draw_closed_eye, EYE, WHITE, EYE2, MOUTH, TONGUE,
)


class Species:
    kind = ""
    label = ""
    has_tail = False
    arm_color = None
    O = L = D = C = CS = K = P = (0, 0, 0)
    EYE = EYE
    WHITE = WHITE

    def tail(self, cv, pts):
        if self.has_tail:
            banded_tail(cv, pts, self.tail_edge, self.tail_bands)

    def arm(self, cv, pts):
        cv.spline(pts, self.arm_color or self.O)

    def sit_thighs(self, cv, cx, cy):
        pass

    def sleep_ball(self, cv):
        pass

    def sleep_extras(self, cv):
        pass


class RedPanda(Species):
    kind = "redpanda"
    label = "RED PANDA"
    has_tail = True
    O = (198, 86, 50)
    L = (234, 142, 86)
    D = (122, 50, 36)
    C = (252, 236, 212)
    CS = (228, 196, 164)
    K = (54, 34, 30)
    P = (240, 144, 128)
    DK = (84, 42, 34)
    BK = (50, 32, 28)
    arm_color = D
    tail_edge = D
    tail_bands = [(0.15, O), (0.30, C), (0.46, O), (0.61, C), (0.76, O), (0.90, C), (1.0, D)]

    # ----- head, front view -----
    def _ear_front(self, cv, cx, cy, r, side, s):
        ex = cx + side * r * 0.76
        ey = cy - r * 0.64
        cv.ellipse(ex, ey, 4.0 * s, 4.2 * s, self.O)
        cv.ellipse(ex, ey + 0.4 * s, 2.7 * s, 2.9 * s, self.C)
        cv.ellipse(ex, ey + 0.8 * s, 1.3 * s, 1.5 * s, self.D)

    def head_front_base(self, cv, cx, cy, r=8.6, ear_scale=1.0):
        s = ear_scale * r / 8.6
        self._ear_front(cv, cx, cy, r, -1, s)
        self._ear_front(cv, cx, cy, r, 1, s)
        cv.disc(cx, cy, r, self.O)
        cv.ellipse(cx - r * 0.56, cy + r * 0.30, r * 0.45, r * 0.38, self.C)
        cv.ellipse(cx + r * 0.56, cy + r * 0.30, r * 0.45, r * 0.38, self.C)
        cv.ellipse(cx, cy + r * 0.42, r * 0.60, r * 0.43, self.C)
        cv.ellipse(cx - r * 0.47, cy - r * 0.52, r * 0.21, r * 0.15, self.C)
        cv.ellipse(cx + r * 0.47, cy - r * 0.52, r * 0.21, r * 0.15, self.C)

    def head_front_detail(self, cv, cx, cy, r=8.6, eyes="open", mouth="smile", ear_scale=1.0):
        ey = cy - r * 0.12
        for side in (-1, 1):
            ex = cx + side * r * 0.46
            if eyes == "closed":
                draw_closed_eye(cv, ex, ey + 0.4, 2.2, self.K)
            else:
                cv.eye(ex, ey, 2.3)
            cv.spline([(ex + side * 0.9, ey + 2.4, 0.9), (ex + side * 1.5, ey + 4.2, 0.8)],
                      self.D, steps=5)
        ny = cy + r * 0.28
        cv.disc(cx, ny, 1.8, self.BK)
        my = ny + 2.4
        if mouth == "open":
            cv.ellipse(cx, my + 0.7, 2.0, 1.5, MOUTH)
            cv.disc(cx, my + 1.4, 0.9, TONGUE)
        elif mouth == "sleep":
            cv.set(round(cx) - 1, round(my), self.K)
            cv.set(round(cx), round(my) + 1, self.K)
            cv.set(round(cx) + 1, round(my), self.K)
        else:
            for dx in range(-2, 3):
                cv.set(round(cx + dx), round(my + (1 if abs(dx) % 2 == 1 else 0)), self.K)
        for side in (-1, 1):
            cv.disc(cx + side * r * 0.80, cy + r * 0.52, 1.4, self.P)

    # ----- head, side view -----
    def head_side_base(self, cv, hx, hy, r=8.4, facing=-1):
        s = r / 8.6
        ex = hx - facing * r * 0.22
        ey = hy - r * 0.70
        cv.ellipse(ex, ey, 3.8 * s, 4.1 * s, self.O)
        cv.ellipse(ex, ey + 0.4 * s, 2.6 * s, 2.8 * s, self.C)
        cv.ellipse(ex, ey + 0.8 * s, 1.25 * s, 1.45 * s, self.D)
        cv.disc(hx, hy, r, self.O)
        cv.ellipse(hx - facing * r * 0.08, hy + r * 0.34, r * 0.56, r * 0.42, self.C)
        cv.ellipse(hx + facing * r * 0.50, hy + r * 0.38, r * 0.62, r * 0.42, self.C)
        cv.ellipse(hx + facing * r * 0.30, hy - r * 0.50, r * 0.23, r * 0.16, self.C)

    def head_side_detail(self, cv, hx, hy, r=8.4, facing=-1, eyes="open", mouth="smile"):
        f = facing
        ex = hx + f * r * 0.32
        ey = hy - r * 0.06
        if eyes == "closed":
            draw_closed_eye(cv, ex, ey + 0.4, 2.1, self.K)
        else:
            cv.eye(ex, ey, 2.3)
        cv.spline([(ex - f * 0.2, ey + 2.3, 0.9), (ex - f * 1.9, ey + 4.5, 0.8)],
                  self.D, steps=5)
        nx = hx + f * r * 1.02
        ny = hy + r * 0.30
        cv.disc(nx, ny, 1.65, self.BK)
        my = ny + 2.2
        if mouth == "open":
            cv.ellipse(nx - f * 1.8, my + 0.8, 2.0, 1.4, MOUTH)
            cv.disc(nx - f * 1.6, my + 1.4, 0.8, TONGUE)
        elif mouth == "sleep":
            cv.set(round(nx - f * 1.4), round(my), self.K)
            cv.set(round(nx - f * 2.2), round(my + 1), self.K)
            cv.set(round(nx - f * 3.0), round(my), self.K)
        else:
            cv.spline([(nx - f * 0.6, my, 0.65), (nx - f * 2.4, my + 1.2, 0.65),
                       (nx - f * 4.2, my, 0.65)], self.K, steps=5)
        cv.disc(hx - f * r * 0.02, hy + r * 0.58, 1.4, self.P)

    # ----- limbs -----
    def foot(self, cv, x, y, rx, ry, ang=0.0):
        cv.ellipse(x, y, rx, ry, self.DK, ang=ang)
        cv.ellipse(x - rx * 0.1, y - ry * 0.25, rx * 0.5, ry * 0.42, self.D, ang=ang)

    def paw(self, cv, x, y, r=2.2):
        cv.ellipse(x, y, r * 1.05, r * 1.05, self.DK)
        cv.ellipse(x - r * 0.3, y - r * 0.25, r * 0.45, r * 0.4, self.L)

    def tucked_paw(self, cv, x, y):
        cv.ellipse(x, y, 2.9, 2.1, self.DK)
        cv.ellipse(x - 0.4, y - 0.3, 1.3, 0.9, self.L)


class Fox(Species):
    kind = "fox"
    label = "FOX"
    has_tail = True
    O = (220, 116, 46)
    L = (246, 172, 92)
    D = (160, 72, 34)
    C = (252, 242, 220)
    CS = (230, 206, 176)
    K = (48, 32, 30)
    P = (244, 170, 140)
    BK = (54, 38, 36)
    arm_color = O
    tail_edge = D
    tail_bands = [(0.87, O), (1.0, C)]

    # ----- head, front view -----
    def _ear_front(self, cv, cx, cy, r, side, s):
        A = (cx + side * r * 0.86, cy - r * 0.34)
        B = (cx + side * r * 0.72, cy - r * 1.60 * s)
        Cc = (cx + side * r * 0.08, cy - r * 0.86)
        cv.poly([A, B, Cc], self.O)
        Ai = (cx + side * r * 0.70, cy - r * 0.50)
        Bi = (cx + side * r * 0.68, cy - r * 1.30 * s)
        Ci = (cx + side * r * 0.26, cy - r * 0.82)
        cv.poly([Ai, Bi, Ci], self.C)
        tv = (cx + side * r * 0.70, cy - r * 1.02 * s)
        ti = (cx + side * r * 0.44, cy - r * 1.02 * s)
        cv.poly([B, tv, ti], self.BK)

    def head_front_base(self, cv, cx, cy, r=8.6, ear_scale=1.0):
        s = ear_scale * r / 8.6
        self._ear_front(cv, cx, cy, r, -1, s)
        self._ear_front(cv, cx, cy, r, 1, s)
        cv.disc(cx, cy, r, self.O)
        cv.ellipse(cx - r * 0.50, cy + r * 0.32, r * 0.42, r * 0.37, self.C)
        cv.ellipse(cx + r * 0.50, cy + r * 0.32, r * 0.42, r * 0.37, self.C)
        cv.ellipse(cx, cy + r * 0.44, r * 0.56, r * 0.40, self.C)
        cv.poly([(cx - r * 0.80, cy + r * 0.20), (cx - r * 1.14, cy + r * 0.42),
                 (cx - r * 0.78, cy + r * 0.58)], self.C)
        cv.poly([(cx + r * 0.80, cy + r * 0.20), (cx + r * 1.14, cy + r * 0.42),
                 (cx + r * 0.78, cy + r * 0.58)], self.C)

    def head_front_detail(self, cv, cx, cy, r=8.6, eyes="open", mouth="smile", ear_scale=1.0):
        ey = cy - r * 0.10
        for side in (-1, 1):
            ex = cx + side * r * 0.44
            if eyes == "closed":
                draw_closed_eye(cv, ex, ey + 0.4, 2.2, self.K)
            else:
                cv.eye(ex, ey, 2.3)
        ny = cy + r * 0.30
        cv.disc(cx, ny, 1.75, self.BK)
        my = ny + 2.4
        if mouth == "open":
            cv.ellipse(cx, my + 0.7, 2.0, 1.5, MOUTH)
            cv.disc(cx, my + 1.4, 0.9, TONGUE)
        elif mouth == "sleep":
            cv.set(round(cx) - 1, round(my), self.K)
            cv.set(round(cx), round(my) + 1, self.K)
            cv.set(round(cx) + 1, round(my), self.K)
        else:
            for dx in range(-2, 3):
                cv.set(round(cx + dx), round(my + (1 if abs(dx) % 2 == 1 else 0)), self.K)
        for side in (-1, 1):
            cv.disc(cx + side * r * 0.74, cy + r * 0.46, 1.3, self.P)

    # ----- head, side view -----
    def head_side_base(self, cv, hx, hy, r=8.4, facing=-1):
        f = facing
        A = (hx - f * r * 0.02, hy - r * 0.62)
        B = (hx - f * r * 0.28, hy - r * 1.64)
        Cc = (hx - f * r * 0.84, hy - r * 0.50)
        cv.poly([A, B, Cc], self.O)
        Ai = (hx - f * r * 0.18, hy - r * 0.74)
        Bi = (hx - f * r * 0.30, hy - r * 1.34)
        Ci = (hx - f * r * 0.66, hy - r * 0.64)
        cv.poly([Ai, Bi, Ci], self.C)
        cv.poly([B, (hx - f * r * 0.20, hy - r * 1.14), (hx - f * r * 0.46, hy - r * 1.14)], self.BK)
        cv.disc(hx, hy, r, self.O)
        cv.ellipse(hx + f * r * 0.58, hy + r * 0.38, r * 0.66, r * 0.42, self.C)
        cv.ellipse(hx + f * r * 0.14, hy + r * 0.36, r * 0.48, r * 0.40, self.C)
        cv.poly([(hx - f * r * 0.18, hy + r * 0.38), (hx - f * r * 0.84, hy + r * 0.46),
                 (hx - f * r * 0.20, hy + r * 0.72)], self.C)

    def head_side_detail(self, cv, hx, hy, r=8.4, facing=-1, eyes="open", mouth="smile"):
        f = facing
        ex = hx + f * r * 0.30
        ey = hy - r * 0.10
        if eyes == "closed":
            draw_closed_eye(cv, ex, ey + 0.4, 2.1, self.K)
        else:
            cv.eye(ex, ey, 2.3)
        nx = hx + f * r * 1.10
        ny = hy + r * 0.28
        cv.disc(nx, ny, 1.65, self.BK)
        my = ny + 2.2
        if mouth == "open":
            cv.ellipse(nx - f * 1.9, my + 0.8, 2.0, 1.4, MOUTH)
            cv.disc(nx - f * 1.7, my + 1.4, 0.8, TONGUE)
        elif mouth == "sleep":
            cv.set(round(nx - f * 1.4), round(my), self.K)
            cv.set(round(nx - f * 2.2), round(my + 1), self.K)
            cv.set(round(nx - f * 3.0), round(my), self.K)
        else:
            cv.spline([(nx - f * 0.6, my, 0.65), (nx - f * 2.4, my + 1.2, 0.65),
                       (nx - f * 4.2, my, 0.65)], self.K, steps=5)
        cv.disc(hx - f * r * 0.02, hy + r * 0.58, 1.35, self.P)

    # ----- limbs -----
    def foot(self, cv, x, y, rx, ry, ang=0.0):
        cv.ellipse(x, y, rx, ry, self.BK, ang=ang)
        cv.ellipse(x - rx * 0.05, y - ry * 0.3, rx * 0.5, ry * 0.4, self.D, ang=ang)

    def paw(self, cv, x, y, r=2.2):
        cv.ellipse(x, y, r * 1.05, r * 1.05, self.BK)
        cv.ellipse(x - r * 0.3, y - r * 0.25, r * 0.43, r * 0.4, self.L)

    def tucked_paw(self, cv, x, y):
        cv.ellipse(x, y, 2.9, 2.1, self.BK)
        cv.ellipse(x - 0.4, y - 0.3, 1.3, 0.9, self.L)


class Frog(Species):
    kind = "frog"
    label = "FROG"
    has_tail = False
    O = (98, 170, 80)
    L = (160, 214, 112)
    D = (58, 120, 68)
    C = (238, 236, 168)
    CS = (204, 208, 132)
    K = (34, 62, 44)
    P = (246, 158, 122)
    EYE = (26, 36, 24)
    arm_color = O

    def sit_thighs(self, cv, cx, cy):
        for side in (-1, 1):
            cv.ellipse(cx + side * 7.0, cy + 3.2, 3.6, 4.4, self.O)
            cv.ellipse(cx + side * 7.6, cy + 1.8, 1.6, 2.0, self.L)

    # ----- head, front view -----
    def head_front_base(self, cv, cx, cy, r=8.6, ear_scale=1.0):
        for side in (-1, 1):
            ex = cx + side * r * 0.60
            ey = cy - r * 0.68
            cv.disc(ex, ey + r * 0.16, r * 0.46, self.O)
        cv.ellipse(cx, cy + r * 0.10, r * 1.08, r * 0.80, self.O)
        cv.ellipse(cx, cy + r * 0.62, r * 0.66, r * 0.28, self.C)

    def head_front_detail(self, cv, cx, cy, r=8.6, eyes="open", mouth="smile", ear_scale=1.0):
        for side in (-1, 1):
            ex = cx + side * r * 0.60
            ey = cy - r * 0.68
            if eyes == "closed":
                draw_closed_eye(cv, ex, ey + 0.5, 2.2, self.K)
            else:
                cv.disc(ex, ey, r * 0.30, WHITE)
                cv.disc(ex + side * 0.2, ey + 0.25, r * 0.17, self.EYE)
                cv.set(round(ex + side * 0.2) - 1, round(ey + 0.25) - 1, WHITE)
        for dx, dy, rr in ((-0.24, -0.30, 0.085), (0.10, -0.40, 0.095), (0.42, -0.20, 0.07)):
            cv.disc(cx + dx * r, cy + dy * r, max(0.8, rr * r), self.D)
        cv.set(round(cx) - 2, round(cy) + 1, self.K)
        cv.set(round(cx) + 2, round(cy) + 1, self.K)
        mw = r * 0.66
        my = cy + r * 0.26
        if mouth == "open":
            cv.ellipse(cx, cy + r * 0.38, r * 0.34, r * 0.22, MOUTH)
            cv.ellipse(cx, cy + r * 0.48, r * 0.18, r * 0.09, TONGUE)
            cv.spline([(cx - mw, my, 0.65), (cx - r * 0.30, cy + r * 0.34, 0.65)], self.K, steps=5)
            cv.spline([(cx + mw, my, 0.65), (cx + r * 0.30, cy + r * 0.34, 0.65)], self.K, steps=5)
        elif mouth == "sleep":
            cv.spline([(cx - 2.0, my + 1, 0.7), (cx, my + 1.9, 0.7), (cx + 2.0, my + 1, 0.7)],
                      self.K, steps=5)
        else:
            cv.spline([(cx - mw, my, 0.75), (cx - mw * 0.45, cy + r * 0.45, 0.75),
                       (cx, cy + r * 0.50, 0.75), (cx + mw * 0.45, cy + r * 0.45, 0.75),
                       (cx + mw, my, 0.75)], self.K, steps=5)
        for side in (-1, 1):
            cv.disc(cx + side * r * 0.86, cy + r * 0.26, 1.6, self.P)

    # ----- head, side view -----
    def head_side_base(self, cv, hx, hy, r=8.4, facing=-1):
        f = facing
        bx = hx + f * r * 0.28
        by = hy - r * 0.68
        cv.disc(bx, by + r * 0.14, r * 0.46, self.O)
        cv.ellipse(hx, hy + r * 0.06, r * 1.04, r * 0.82, self.O)
        cv.ellipse(hx + f * r * 0.40, hy + r * 0.50, r * 0.54, r * 0.28, self.C)

    def head_side_detail(self, cv, hx, hy, r=8.4, facing=-1, eyes="open", mouth="smile"):
        f = facing
        bx = hx + f * r * 0.28
        by = hy - r * 0.68
        if eyes == "closed":
            draw_closed_eye(cv, bx, by + 0.5, 2.2, self.K)
        else:
            cv.disc(bx + f * 0.4, by, r * 0.30, WHITE)
            cv.disc(bx + f * 0.8, by + 0.25, r * 0.17, self.EYE)
            cv.set(round(bx + f * 0.8) - 1, round(by + 0.25) - 1, WHITE)
        cv.disc(hx - f * r * 0.20, hy - r * 0.26, 1.0, self.D)
        cv.disc(hx - f * r * 0.52, hy - r * 0.02, 0.85, self.D)
        cv.set(round(hx + f * r * 0.78), round(hy + r * 0.02), self.K)
        if mouth == "open":
            mx = hx + f * r * 0.36
            my = hy + r * 0.44
            cv.ellipse(mx, my, r * 0.34, r * 0.22, MOUTH)
            cv.ellipse(mx + f * 0.4, my + r * 0.07, r * 0.18, r * 0.09, TONGUE)
            cv.spline([(hx + f * r * 0.98, hy + r * 0.18, 0.7), (hx + f * r * 0.70, hy + r * 0.34, 0.7)],
                      self.K, steps=4)
            cv.spline([(mx - f * r * 0.32, hy + r * 0.48, 0.7), (hx - f * r * 0.34, hy + r * 0.36, 0.7)],
                      self.K, steps=4)
        elif mouth == "sleep":
            cv.spline([(hx + f * r * 0.55, hy + r * 0.42, 0.7), (hx - f * r * 0.15, hy + r * 0.40, 0.7)],
                      self.K, steps=4)
        else:
            cv.spline([(hx + f * r * 0.98, hy + r * 0.18, 0.75),
                       (hx + f * r * 0.46, hy + r * 0.44, 0.75),
                       (hx - f * r * 0.34, hy + r * 0.36, 0.75)], self.K, steps=5)
        cv.disc(hx + f * r * 0.02, hy + r * 0.16, 1.5, self.P)

    # ----- limbs -----
    def foot(self, cv, x, y, rx, ry, ang=0.0):
        import math as _m
        cv.ellipse(x, y, rx, ry, self.O, ang=ang)
        cv.ellipse(x, y, rx * 0.72, ry * 0.62, self.L, ang=ang)
        ca, sa = _m.cos(ang), _m.sin(ang)
        for dx, dy in ((-rx * 0.62, -ry * 0.35), (0, -ry * 0.7), (rx * 0.62, -ry * 0.35)):
            tx = x + dx * ca - dy * sa
            ty = y + dx * sa + dy * ca
            cv.disc(tx, ty, max(1.0, min(rx, ry) * 0.45), self.L)

    def paw(self, cv, x, y, r=2.2):
        cv.ellipse(x, y, r * 1.05, r * 1.05, self.O)
        for dx, dy in ((0, -r * 0.85), (-r * 0.85, -r * 0.25), (r * 0.85, -r * 0.25)):
            cv.disc(x + dx, y + dy, max(0.9, r * 0.45), self.L)

    def tucked_paw(self, cv, x, y):
        cv.ellipse(x, y, 2.9, 2.1, self.O)
        cv.disc(x - 1.4, y - 1.0, 1.0, self.L)
        cv.disc(x, y - 1.6, 1.0, self.L)
        cv.disc(x + 1.4, y - 1.0, 1.0, self.L)

    def sleep_ball(self, cv):
        cv.ellipse(24, 29, 12.2, 10.2, self.O)
        cv.ellipse(21.5, 32.8, 7.5, 5.0, self.C)
        cv.spline([(31.0, 20.0, 3.8), (36.8, 26.5, 4.5), (35.8, 34.0, 4.6),
                   (29.0, 38.8, 4.0), (22.0, 39.2, 3.2)], self.O)
        cv.spline([(33.4, 21.6, 1.3), (36.4, 27.0, 1.5), (35.3, 33.5, 1.5),
                   (29.5, 37.2, 1.3)], self.L)
        cv.disc(20.0, 40.0, 1.2, self.L)
        cv.disc(21.8, 40.4, 1.2, self.L)


class Penguin(Species):
    kind = "penguin"
    label = "PENGUIN"
    has_tail = False
    O = (40, 52, 78)
    L = (66, 84, 116)
    D = (26, 34, 54)
    C = (250, 250, 248)
    CS = (208, 220, 234)
    K = (22, 28, 42)
    P = (240, 156, 146)
    BK = (246, 162, 62)
    BKL = (252, 198, 100)
    BKD = (210, 118, 42)
    arm_color = O

    # ----- head, front view -----
    def head_front_base(self, cv, cx, cy, r=8.6, ear_scale=1.0):
        s = ear_scale * r / 8.6
        cv.poly([(cx - 1.1 * s, cy - r + 1.0), (cx + 0.2 * s, cy - r - 2.0 * s),
                 (cx + 1.5 * s, cy - r + 1.2)], self.O)
        cv.disc(cx, cy, r, self.O)
        cv.ellipse(cx, cy + r * 0.22, r * 0.74, r * 0.66, self.C)
        cv.ellipse(cx - r * 0.30, cy - r * 0.12, r * 0.42, r * 0.44, self.C)
        cv.ellipse(cx + r * 0.30, cy - r * 0.12, r * 0.42, r * 0.44, self.C)
        cv.poly([(cx - r * 0.32, cy + r * 0.22), (cx, cy + r * 0.17),
                 (cx + r * 0.32, cy + r * 0.22), (cx, cy + r * 0.56)], self.BK)

    def head_front_detail(self, cv, cx, cy, r=8.6, eyes="open", mouth="smile", ear_scale=1.0):
        ey = cy - r * 0.08
        for side in (-1, 1):
            ex = cx + side * r * 0.34
            if eyes == "closed":
                draw_closed_eye(cv, ex, ey + 0.4, 2.1, self.K)
            else:
                cv.eye(ex, ey, 2.2)
        cv.disc(cx - r * 0.10, cy + r * 0.32, 0.8, self.BKL)
        if mouth == "open":
            cv.ellipse(cx, cy + r * 0.50, r * 0.21, r * 0.13, MOUTH)
            cv.ellipse(cx, cy + r * 0.66, r * 0.22, r * 0.11, self.BKD)
        elif mouth == "sleep":
            cv.spline([(cx - 2.0, cy + r * 0.52, 0.6), (cx, cy + r * 0.56, 0.6),
                       (cx + 2.0, cy + r * 0.52, 0.6)], self.K, steps=4)
        else:
            cv.spline([(cx - 1.8, cy + r * 0.52, 0.6), (cx, cy + r * 0.57, 0.6),
                       (cx + 1.8, cy + r * 0.52, 0.6)], self.BKD, steps=4)
        for side in (-1, 1):
            cv.disc(cx + side * r * 0.60, cy + r * 0.40, 1.4, self.P)

    # ----- head, side view -----
    def head_side_base(self, cv, hx, hy, r=8.4, facing=-1):
        f = facing
        s = r / 8.6
        cv.poly([(hx - 1.1 * s, hy - r + 1.0), (hx + 0.2 * s, hy - r - 2.0 * s),
                 (hx + 1.5 * s, hy - r + 1.2)], self.O)
        cv.disc(hx, hy, r, self.O)
        cv.ellipse(hx + f * r * 0.42, hy + r * 0.16, r * 0.64, r * 0.58, self.C)
        cv.poly([(hx + f * r * 0.80, hy + r * 0.10), (hx + f * r * 1.66, hy + r * 0.32),
                 (hx + f * r * 0.82, hy + r * 0.54)], self.BK)

    def head_side_detail(self, cv, hx, hy, r=8.4, facing=-1, eyes="open", mouth="smile"):
        f = facing
        ex = hx + f * r * 0.30
        ey = hy - r * 0.08
        if eyes == "closed":
            draw_closed_eye(cv, ex, ey + 0.4, 2.1, self.K)
        else:
            cv.eye(ex, ey, 2.2)
        cv.disc(hx + f * r * 1.0, hy + r * 0.27, 0.9, self.BKL)
        if mouth == "open":
            cv.ellipse(hx + f * r * 0.98, hy + r * 0.54, r * 0.22, r * 0.12, MOUTH)
            cv.ellipse(hx + f * r * 1.06, hy + r * 0.68, r * 0.22, r * 0.10, self.BKD)
        elif mouth == "sleep":
            cv.spline([(hx + f * r * 1.30, hy + r * 0.56, 0.6),
                       (hx + f * r * 0.95, hy + r * 0.48, 0.6)], self.BKD, steps=4)
        else:
            cv.spline([(hx + f * r * 0.90, hy + r * 0.40, 0.6),
                       (hx + f * r * 1.30, hy + r * 0.40, 0.6)], self.BKD, steps=4)
        cv.disc(hx + f * r * 0.16, hy + r * 0.42, 1.4, self.P)

    # ----- limbs -----
    def foot(self, cv, x, y, rx, ry, ang=0.0):
        cv.ellipse(x, y, rx, ry, self.BK, ang=ang)
        cv.ellipse(x, y + ry * 0.35, rx * 0.82, ry * 0.42, self.BKD, ang=ang)
        cv.ellipse(x - rx * 0.25, y - ry * 0.25, rx * 0.45, ry * 0.35, self.BKL, ang=ang)

    def paw(self, cv, x, y, r=2.2):
        cv.ellipse(x, y, r * 1.15, r * 0.98, self.O)
        cv.ellipse(x - r * 0.25, y - r * 0.25, r * 0.38, r * 0.32, self.L)

    def tucked_paw(self, cv, x, y):
        cv.ellipse(x, y, 3.0, 1.9, self.O)
        cv.ellipse(x - 0.4, y - 0.3, 1.2, 0.8, self.L)

    def sleep_ball(self, cv):
        cv.ellipse(24, 29, 12.0, 10.5, self.O)
        cv.ellipse(23.5, 31.8, 8.2, 6.6, self.C)
        cv.ellipse(24.0, 36.6, 6.2, 1.8, self.CS)
        cv.ellipse(19.8, 39.0, 3.4, 2.0, self.BK)
        cv.spline([(30.5, 20.5, 3.6), (36.0, 27.5, 4.2), (35.0, 34.0, 4.2),
                   (28.5, 38.5, 3.8), (22.0, 38.8, 3.0)], self.O)
        cv.spline([(33.2, 21.6, 1.2), (36.8, 28.0, 1.4), (35.8, 33.8, 1.4),
                   (29.2, 37.2, 1.3)], self.L)
