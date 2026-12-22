"""Ten shared poses for the animal test sheets.

The layouts, props and backgrounds match the 10 Pixel Squirrels poses.
Each species kit supplies the body parts that differ (tail, ears, face, feet).
"""
import math

from animal_art import (
    Canvas, draw_leaf, draw_flower, draw_rain, draw_z,
    draw_acorn, draw_stump, draw_trunk, draw_mushroom, draw_leaf_umbrella,
    RED, REDL, REDD, MUS, MUSL, MUSD, MOON, ZC, RAIN, RAINL, WHITE, OL,
)

# Tail / wrap paths, copied from make_squirrels.py so silhouettes line up.
TAIL1 = [(28.5, 39, 5.0), (34, 38, 6.2), (37.8, 33, 7.3), (39, 27, 7.8),
         (37.5, 21, 7.3), (34, 16.5, 6.5), (30.5, 14, 5.5), (28.5, 14.5, 3.8)]
TAIL2 = [(27, 37, 4.6), (33, 35.5, 5.8), (36.8, 30, 6.6), (37.6, 23.5, 6.8),
         (35.4, 17.5, 6.2), (31.6, 13.6, 5.2), (28.8, 13.2, 3.8)]
TAIL3 = [(27.5, 37, 4.8), (34, 36, 6.0), (38.4, 31, 6.9), (39.4, 24.5, 7.0),
         (37.2, 18.4, 6.4), (33.4, 14.2, 5.6), (30.2, 13.6, 4.0)]
TAIL4 = [(15.5, 20.5, 4.4), (11.5, 18.6, 5.2), (8.4, 15.2, 5.8), (6.8, 10.8, 5.8),
         (8.2, 6.8, 4.8), (11.6, 4.8, 3.4), (14.2, 5.2, 2.3), (16.4, 6.2, 1.4)]
TAIL5 = [(28, 40, 4.6), (34, 39.2, 6.0), (38.6, 34.2, 7.0), (40.0, 27.6, 7.2),
         (38.6, 21.4, 6.8), (35.6, 17.0, 5.8), (33.2, 15.4, 3.6)]
TAIL6 = [(31, 14.0, 4.8), (37, 20.8, 6.3), (39.5, 28.5, 6.9), (36.8, 36, 6.6),
         (29.5, 40, 5.8), (22, 41.2, 5.0), (15.5, 40.2, 4.0), (12, 37.4, 2.8)]
TAIL7 = [(31.5, 31.5, 4.8), (36.0, 28.8, 5.8), (38.6, 22.4, 6.4), (37.6, 15.8, 6.3),
         (34.8, 10.8, 5.5), (31.6, 8.6, 4.0)]
TAIL8 = [(19, 38.5, 4.8), (13, 37.5, 5.8), (9.6, 32.5, 6.6), (8.4, 26, 6.8),
         (9.4, 19.5, 6.2), (11.6, 14.8, 5.0), (10.4, 10.6, 3.4)]
TAIL9 = [(26.5, 39.5, 4.8), (31.8, 38.6, 6.0), (36.4, 34.0, 6.8), (38.0, 27.5, 7.0),
         (36.8, 21.0, 6.6), (34.0, 16.6, 5.6), (32.0, 15.2, 3.4)]
TAIL10 = [(28, 25.5, 4.4), (33.4, 24.8, 5.6), (37.2, 20.6, 6.4), (38.4, 14.8, 6.6),
          (36.8, 9.8, 6.2), (34.0, 6.8, 5.0), (31.8, 6.4, 3.2)]


# 1. Acorn Hugger ------------------------------------------------------------
def acorn_hugger(a):
    bg = (214, 240, 226)
    cv = Canvas(bg)
    a.tail(cv, TAIL1)
    cv.ellipse(20, 39.5, 6.2, 5.2, a.O)
    if a.kind == "frog":
        cv.ellipse(22.5, 38.6, 5.8, 4.8, a.O)
        cv.ellipse(21.0, 36.6, 3.2, 1.6, a.L)
    a.foot(cv, 16.0, 42.4, 5.0, 2.7)
    cv.ellipse(21, 34, 8.2, 9.2, a.O)
    cv.ellipse(17.5, 34.8, 4.6, 6.8, a.C)
    a.head_side_base(cv, 16.5, 20, 8.6, -1)
    a.arm(cv, [(18.5, 29.8, 2.8), (15.4, 31.4, 2.3), (12.6, 32.6, 2.1)])
    draw_acorn(cv, 7.8, 35.4)
    a.paw(cv, 11.8, 34.4, 2.2)
    if a.kind == "frog":
        a.foot(cv, 28.2, 42.2, 4.0, 2.2)
    cv.outline(a.K)
    a.head_side_detail(cv, 16.5, 20, 8.6, -1, "open", "smile")
    if a.kind == "frog":
        cv.disc(29.0, 40.5, 1.1, a.L)
    cv.shadow(23, 43.6, 17, 3.0)
    cv.tuft(4, 44)
    cv.tuft(43, 43)
    return cv, bg


# 2. Upright Scout -----------------------------------------------------------
def upright_scout(a):
    bg = (212, 234, 248)
    cv = Canvas(bg)
    a.tail(cv, TAIL2)
    a.foot(cv, 17.4, 42.4, 4.4, 2.6)
    a.foot(cv, 26.6, 42.4, 4.4, 2.6)
    cv.ellipse(22, 33, 7.6, 8.6, a.O)
    cv.ellipse(22, 34.5, 5.0, 6.4, a.C)
    cv.ellipse(17.6, 27.4, 3.0, 3.5, a.O)
    cv.ellipse(26.4, 27.2, 3.4, 3.8, a.O)
    a.head_front_base(cv, 22, 17.5, 8.8)
    a.arm(cv, [(17.6, 28.8, 2.6), (18.8, 30.2, 2.4), (20.2, 31.4, 2.2)])
    a.arm(cv, [(26.4, 28.8, 2.6), (25.2, 30.2, 2.4), (23.8, 31.4, 2.2)])
    a.paw(cv, 19.8, 31.8, 1.9)
    a.paw(cv, 24.2, 31.8, 1.9)
    cv.outline(a.K)
    a.head_front_detail(cv, 22, 17.5, 8.8, "open", "smile")
    for x in (16, 19, 25, 28):
        cv.set(x, 44, a.K)
    cv.disc(6.5, 7.0, 2.2, WHITE, bg_only=True)
    cv.disc(9.5, 6.0, 3.0, WHITE, bg_only=True)
    cv.disc(12.8, 7.2, 2.0, WHITE, bg_only=True)
    cv.ellipse(9.5, 8.2, 5.2, 1.4, WHITE, bg_only=True)
    cv.disc(40.0, 6.0, 1.8, WHITE, bg_only=True)
    cv.disc(42.6, 6.6, 1.3, WHITE, bg_only=True)
    cv.shadow(22, 44.6, 14, 2.4)
    return cv, bg


# 3. Stump Peeker ------------------------------------------------------------
def stump_peeker(a):
    bg = (250, 236, 206)
    cv = Canvas(bg)
    a.tail(cv, TAIL3)
    a.head_front_base(cv, 21, 15.8, 8.6)
    draw_stump(cv)
    a.paw(cv, 15.2, 27.8, 2.4)
    a.paw(cv, 26.6, 27.8, 2.4)
    cv.disc(5.6, 43.2, 1.2, a.C)
    cv.disc(5.6, 42.2, 1.1, a.C)
    cv.ellipse(5.6, 40.8, 3.0, 2.0, MUS)
    cv.set(4, 40, WHITE)
    cv.set(7, 41, WHITE)
    cv.outline(a.K)
    a.head_front_detail(cv, 21, 15.8, 8.6, "open", "smile")
    if a.kind in ("redpanda", "fox"):
        for x in (14, 16, 26, 28):
            cv.set(x, 29, a.K)
    cv.shadow(19, 45.2, 13.5, 2.0)
    cv.tuft(40, 43)
    cv.tuft(44, 42)
    cv.tuft(3, 45)
    return cv, bg


# 4. Mid-Leap ----------------------------------------------------------------
def mid_leap(a):
    bg = (233, 224, 247)
    cv = Canvas(bg)
    a.tail(cv, TAIL4)
    a.arm(cv, [(17, 25.5, 3.6), (12.4, 28, 2.8), (8.6, 30.2, 2.4)])
    a.foot(cv, 6.6, 31.0, 3.8, 2.4, ang=math.radians(-27))
    if a.kind == "frog":
        a.arm(cv, [(17.5, 23.3, 3.0), (13.5, 24.3, 2.3), (10.5, 25.8, 2.0)])
        a.foot(cv, 8.8, 26.2, 3.4, 2.1, ang=math.radians(-22))
    if a.kind == "penguin":
        cv.poly([(14.5, 21.5), (10.5, 23.0), (14.8, 26.5)], a.O)
    cv.ellipse(24, 22, 11.2, 6.6, a.O, ang=math.radians(-8))
    cv.ellipse(25.5, 25.8, 7.6, 3.2, a.C, ang=math.radians(-8))
    if a.kind == "frog":
        for x, y, rr in ((20, 18.5, 1.0), (23.5, 17.2, 0.9), (27, 17.6, 0.8)):
            cv.disc(x, y, rr, a.D)
    a.head_side_base(cv, 34.0, 16.6, 7.8, 1)
    a.arm(cv, [(32.5, 24.4, 2.8), (36.6, 26.2, 2.4), (39.6, 27.2, 2.2)])
    a.paw(cv, 40.6, 27.3, 2.2)
    cv.outline(a.K)
    a.head_side_detail(cv, 34.0, 16.6, 7.8, 1, "open", "open")
    cv.shadow(24, 41.6, 12, 2.3)
    cv.sparkle(42, 6, (250, 246, 255))
    cv.sparkle(4, 6, (250, 246, 255))
    cv.sparkle(45, 34, (250, 246, 255))
    return cv, bg


# 5. Cozy Scarf --------------------------------------------------------------
def cozy_scarf(a):
    bg = (252, 224, 230)
    cv = Canvas(bg)
    a.tail(cv, TAIL5)
    a.sit_thighs(cv, 20.5, 37.3)
    a.foot(cv, 15.6, 43.0, 4.6, 2.5)
    a.foot(cv, 25.4, 43.0, 4.6, 2.5)
    cv.ellipse(20.5, 35.5, 8.4, 8.8, a.O)
    cv.ellipse(20.5, 36.2, 5.2, 6.4, a.C)
    a.head_front_base(cv, 20.5, 17.2, 8.8)
    cv.spline([(11.5, 27.3, 2.9), (20.5, 27.9, 3.2), (29.5, 27.3, 2.9)], RED)
    cv.spline([(12.2, 29.3, 0.7), (20.5, 29.9, 0.8), (28.8, 29.3, 0.7)], REDD, steps=10)
    cv.spline([(13.2, 25.7, 0.7), (20.5, 26.2, 0.8), (27.8, 25.7, 0.7)], REDL, steps=10)
    cv.spline([(27.6, 28.8, 2.7), (29.4, 32.4, 2.5), (30.8, 36.4, 2.4)], RED)
    cv.spline([(27.2, 30.2, 0.7), (28.6, 32.8, 0.7), (29.6, 35.4, 0.7)], REDL, steps=10)
    cv.spline([(29.4, 34.4, 0.7), (31.2, 36.8, 0.7)], REDD, steps=8)
    for fx, fy in ((29.6, 39.4), (31.2, 39.6), (32.8, 39.2)):
        cv.disc(fx, fy, 0.9, RED)
    cv.ellipse(14.6, 34.2, 2.9, 2.8, a.O)
    cv.ellipse(26.4, 34.2, 2.9, 2.8, a.O)
    draw_acorn(cv, 20.6, 37.0)
    a.paw(cv, 15.2, 37.4, 2.2)
    a.paw(cv, 26.0, 37.4, 2.2)
    cv.outline(a.K)
    a.head_front_detail(cv, 20.5, 17.2, 8.8, "open", "smile")
    for x in (14, 17, 24, 27):
        cv.set(x, 45, a.K)
    for x, y, r in ((5, 8, 1.2), (10, 4, 0.9), (4, 21, 1.0), (7, 35, 1.2),
                    (44, 6, 1.1), (39, 3, 0.9)):
        cv.disc(x, y, r, WHITE, bg_only=True)
    cv.shadow(20.5, 45.2, 15.5, 2.2)
    return cv, bg


# 6. Dreamer -----------------------------------------------------------------
def dreamer(a):
    bg = (196, 212, 242)
    cv = Canvas(bg)
    if a.has_tail:
        a.tail(cv, TAIL6)
        cv.ellipse(23, 28, 11.0, 10.0, a.O)
    else:
        a.sleep_ball(cv)
    a.head_side_base(cv, 17.5, 26.5, 7.6, -1)
    a.tucked_paw(cv, 19.0, 35.3)
    cv.outline(a.K)
    a.head_side_detail(cv, 17.5, 26.5, 7.6, -1, "closed", "sleep")
    cv.disc(7.0, 8.0, 3.6, MOON, bg_only=True)
    cv.disc(9.4, 6.6, 3.0, bg)
    draw_z(cv, 16, 3, 3)
    draw_z(cv, 21, 1, 4)
    cv.bgpx(11, 3, ZC)
    cv.bgpx(40, 5, ZC)
    cv.bgpx(44, 12, ZC)
    cv.sparkle(43, 7, glow=(230, 238, 252))
    cv.shadow(24, 45.6, 17, 1.8)
    return cv, bg


# 7. Tree Climber ------------------------------------------------------------
def tree_climber(a):
    bg = (212, 236, 196)
    cv = Canvas(bg)
    draw_trunk(cv)
    a.tail(cv, TAIL7)
    if a.kind == "penguin":
        cv.poly([(32.5, 26.5), (38.5, 30.0), (32.8, 34.0)], a.O)
    cv.ellipse(28.0, 25.5, 7.2, 9.0, a.O)
    cv.ellipse(23.2, 26.2, 2.4, 6.2, a.C)
    if a.kind == "frog":
        cv.ellipse(31.8, 29.8, 4.6, 5.2, a.O)
        cv.ellipse(30.8, 27.2, 2.4, 1.6, a.L)
    a.head_side_base(cv, 26.0, 14.0, 7.6, -1)
    a.arm(cv, [(25.5, 23.6, 2.8), (22.4, 23.4, 2.4), (19.8, 23.0, 2.1)])
    a.paw(cv, 18.8, 23.0, 2.2)
    a.arm(cv, [(25.8, 27.2, 2.6), (22.6, 27.6, 2.2), (19.8, 27.6, 2.0)])
    a.paw(cv, 18.8, 27.6, 2.1)
    a.arm(cv, [(26.0, 32.8, 3.2), (22.6, 32.6, 2.5), (19.8, 32.4, 2.2)])
    a.foot(cv, 18.6, 32.4, 2.5, 2.2)
    cv.outline(a.K)
    a.head_side_detail(cv, 26.0, 14.0, 7.6, -1, "open", "smile")
    if a.kind in ("redpanda", "fox"):
        for y in (24, 29, 33):
            cv.set(18, y, a.K)
            cv.set(20, y, a.K)
    draw_leaf(cv, 40.5, 40.0, -0.5)
    draw_leaf(cv, 44.0, 34.5, 0.6)
    draw_leaf(cv, 33.0, 44.5, 0.25)
    cv.tuft(24, 46)
    cv.shadow(27, 45.6, 9.5, 2.0)
    return cv, bg


# 8. Friendly Wave -----------------------------------------------------------
def friendly_wave(a):
    bg = (204, 236, 232)
    cv = Canvas(bg)
    a.tail(cv, TAIL8)
    a.foot(cv, 17.4, 42.6, 4.4, 2.5)
    a.foot(cv, 26.6, 42.6, 4.4, 2.5)
    cv.ellipse(22, 33.5, 7.6, 8.8, a.O)
    cv.ellipse(22, 35.0, 5.0, 6.4, a.C)
    a.head_front_base(cv, 22, 17.0, 8.8)
    a.arm(cv, [(16.6, 29.8, 2.6), (15.6, 32.4, 2.4), (15.2, 34.4, 2.2)])
    a.paw(cv, 15.4, 35.2, 2.2)
    a.arm(cv, [(27.4, 28.4, 2.8), (30.2, 25.2, 2.4), (32.4, 21.6, 2.2)])
    a.paw(cv, 33.6, 19.2, 2.6)
    cv.outline(a.K)
    a.head_front_detail(cv, 22, 17.0, 8.8, "open", "open")
    for x in (16, 19, 25, 28):
        cv.set(x, 44, a.K)
    cv.set(33, 21, a.D)
    cv.set(35, 20, a.D)
    cv.set(36, 18, a.D)
    draw_flower(cv, 41, 44)
    cv.tuft(35, 44)
    cv.shadow(22, 45.0, 15, 2.3)
    cv.sparkle(39, 12, glow=(236, 248, 246))
    cv.bgpx(36, 7, WHITE)
    return cv, bg


# 9. Rainy Day ---------------------------------------------------------------
def rainy_day(a):
    bg = (208, 222, 240)
    cv = Canvas(bg)
    a.tail(cv, TAIL9)
    a.sit_thighs(cv, 21, 37.4)
    a.foot(cv, 16.4, 43.0, 4.4, 2.5)
    a.foot(cv, 25.6, 43.0, 4.4, 2.5)
    cv.ellipse(21, 35.5, 8.2, 8.6, a.O)
    cv.ellipse(21, 36.8, 5.0, 6.2, a.C)
    a.head_front_base(cv, 21, 19.5, 8.4)
    a.arm(cv, [(15.4, 31.0, 2.6), (14.6, 34.0, 2.3)])
    a.paw(cv, 14.8, 35.6, 2.2)
    if not a.has_tail:
        cv.ellipse(28.2, 31.2, 3.6, 4.2, a.O)
    draw_leaf_umbrella(cv)
    a.arm(cv, [(26.8, 31.2, 2.8), (29.8, 29.6, 2.4), (31.4, 27.0, 2.2)])
    a.paw(cv, 31.8, 25.4, 2.5)
    cv.outline(a.K)
    a.head_front_detail(cv, 21, 19.5, 8.4, "open", "smile")
    for x, y in ((7, 15), (12, 21), (5, 28), (12, 35), (41, 16), (43, 25),
                 (40, 33), (44, 39), (8, 22), (42, 10)):
        draw_rain(cv, x, y)
    for x, y in ((10, 17), (40, 21), (6, 33), (43, 31)):
        cv.bgpx(x, y, RAINL)
    cv.shadow(21, 45.0, 15, 2.2)
    return cv, bg


# 10. Mushroom Perch ---------------------------------------------------------
def mushroom_perch(a):
    bg = (254, 230, 208)
    cv = Canvas(bg)
    if a.kind == "mushroom":
        # A violet perch keeps the red-capped sitter easy to see.
        draw_mushroom(cv, cap=(150, 110, 182), cap_l=(190, 156, 218),
                      cap_d=(112, 80, 144))
    else:
        draw_mushroom(cv)
    a.tail(cv, TAIL10)
    a.sit_thighs(cv, 21.5, 27.0)
    a.foot(cv, 16.8, 31.4, 4.0, 2.7)
    a.foot(cv, 26.2, 31.4, 4.0, 2.7)
    cv.ellipse(21.5, 25.5, 7.4, 6.4, a.O)
    cv.ellipse(21.5, 27.2, 4.8, 4.4, a.C)
    a.head_front_base(cv, 21.5, 12.4, 8.2, ear_scale=0.85)
    a.arm(cv, [(16.4, 24.4, 2.8), (15.8, 27.4, 2.4), (16.6, 29.6, 2.2)])
    a.paw(cv, 16.9, 30.4, 2.3)
    a.arm(cv, [(26.6, 24.4, 2.8), (27.2, 27.4, 2.4), (26.4, 29.6, 2.2)])
    a.paw(cv, 26.1, 30.4, 2.3)
    cv.outline(a.K)
    a.head_front_detail(cv, 21.5, 12.4, 8.2, "open", "smile", ear_scale=0.85)
    for x in (15, 18, 25, 28):
        cv.set(x, 33, a.K)
    cv.tuft(5, 45)
    cv.tuft(43, 43)
    cv.shadow(24, 45.0, 17, 2.4)
    return cv, bg


POSES = [
    ("acorn", "ACORN HUGGER", "01-acorn-hugger.png", acorn_hugger),
    ("standing", "UPRIGHT SCOUT", "02-upright-scout.png", upright_scout),
    ("peeking", "STUMP PEEKER", "03-stump-peeker.png", stump_peeker),
    ("leaping", "MID-LEAP", "04-mid-leap.png", mid_leap),
    ("scarf", "COZY SCARF", "05-cozy-scarf.png", cozy_scarf),
    ("sleeping", "DREAMER", "06-dreamer.png", dreamer),
    ("climbing", "TREE CLIMBER", "07-tree-climber.png", tree_climber),
    ("waving", "FRIENDLY WAVE", "08-friendly-wave.png", friendly_wave),
    ("umbrella", "RAINY DAY", "09-rainy-day.png", rainy_day),
    ("mushroom", "MUSHROOM PERCH", "10-mushroom-perch.png", mushroom_perch),
]
