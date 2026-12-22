"""Shared Toke Pals trait data: pals, strains, hangouts and vibes."""

# Strain palettes: (name, hex, A base, B shade, C light, D accent, E accent2)
STRAINS = [
    ("Green Kush", "#6fb054", (112, 176, 84), (70, 130, 64), (168, 220, 112), (240, 140, 56), (250, 226, 140)),
    ("Purple Haze", "#9668cc", (150, 104, 204), (100, 64, 156), (198, 158, 242), (250, 112, 176), (255, 214, 238)),
    ("Golden Diesel", "#ecbc40", (236, 188, 64), (184, 132, 40), (255, 228, 130), (238, 110, 48), (255, 246, 196)),
    ("Blue Dream", "#5c96e0", (92, 150, 224), (56, 100, 170), (150, 204, 250), (64, 224, 236), (224, 246, 255)),
    ("Pink Runtz", "#ee80a6", (238, 128, 166), (186, 76, 128), (255, 182, 208), (160, 66, 150), (255, 236, 244)),
    ("White Widow", "#b2ccb2", (178, 204, 178), (126, 158, 136), (236, 246, 226), (150, 214, 96), (92, 160, 104)),
    ("Red Dragon", "#de5848", (222, 88, 72), (164, 52, 56), (255, 150, 104), (255, 196, 72), (255, 236, 180)),
]

# Vibe list: (slug, name, blurb)
VIBES = [
    ("sleepy", "Sleepy", "half asleep and loving it"),
    ("giggly", "Giggly", "laughing at nothing at all"),
    ("snacky", "Snacky", "always thinking about snacks"),
    ("spacey", "Spacey", "miles away on a tiny planet"),
    ("cozy", "Cozy", "warm, soft and full of love"),
    ("hyped", "Hyped", "ready to run through a wall"),
]

# Hangouts: (slug, name, hex, blurb). The slug names the scene art in art_src/hangouts/.
HABITATS = [
    ("couch-fort", "Couch Fort", "#3c2458", "A soft couch, a warm lamp and string lights."),
    ("star-van", "Star Van", "#1f2f5a", "A little van parked under a big night sky."),
    ("secret-garden", "Secret Garden", "#16423e", "Glowing mushrooms, fireflies and quiet grass."),
    ("arcade-alley", "Arcade Alley", "#221a52", "Neon signs, arcade cabinets and a glossy floor."),
    ("beach-fire", "Beach Bonfire", "#6e3a5c", "Sunset waves, warm sand and a crackling fire."),
    ("cloud-nine", "Cloud Nine", "#4a4498", "A fluffy cloud above the stars."),
]

PALS = [
    {
        "slug": "budling",
        "name": "Budling",
        "blurb": "A frosty little bud with a big heart and a sprout on top.",
        "moves": ["Cloud Puff", "Frost Nap", "Leaf Wiggle"],
    },
    {
        "slug": "doobie-dog",
        "name": "Doobie Dog",
        "blurb": "A loyal pup who never says no to a walk and a good sniff.",
        "moves": ["Tail Chase", "Good Boy", "Sniff Snack"],
    },
    {
        "slug": "bong-buddy",
        "name": "Bong Buddy",
        "blurb": "A bubbly friend with a glass belly and a gurgle laugh.",
        "moves": ["Bubble Burp", "Double Gurgle", "Glass Glint"],
    },
    {
        "slug": "gummy-bear",
        "name": "Gummy Bear",
        "blurb": "A squishy sweetheart with a bouncy, sugary grin.",
        "moves": ["Sugar Bounce", "Jelly Squish", "Sticky Hug"],
    },
    {
        "slug": "pizza-pal",
        "name": "Pizza Pal",
        "blurb": "A warm slice who always brings the munchies.",
        "moves": ["Cheese Pull", "Pepperoni Roll", "Munchies Call"],
    },
    {
        "slug": "shroomie",
        "name": "Shroomie",
        "blurb": "A spotted, spore-blowing buddy with a soft glow.",
        "moves": ["Spore Puff", "Cap Shuffle", "Glow Nap"],
    },
    {
        "slug": "blunt-buddy",
        "name": "Blunt Buddy",
        "blurb": "A smooth rolled pal with a golden band and a slow burn.",
        "moves": ["Slow Burn", "Wrap Roll", "Ember Tap"],
    },
    {
        "slug": "munchies-mug",
        "name": "Munchies Mug",
        "blurb": "A cosy mug of hot cocoa with marshmallows on top.",
        "moves": ["Cocoa Splash", "Mallow Toss", "Warm Hug"],
    },
    {
        "slug": "puff-cloud",
        "name": "Puff Cloud",
        "blurb": "A soft little cloud who blows the sweetest rings.",
        "moves": ["Ring Blow", "Float Away", "Soft Rain"],
    },
    {
        "slug": "lil-lighter",
        "name": "Lil Lighter",
        "blurb": "A pocket flame with a warm head and a sparky grin.",
        "moves": ["Spark Snap", "Flame Flick", "Hot Pocket"],
    },
]
