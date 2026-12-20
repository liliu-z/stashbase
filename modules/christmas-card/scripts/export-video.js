#!/usr/bin/env node
/**
 * Fast 9:16 (720x1280, 30fps) H.264 MP4 exporter for the StashBase Christmas Card.
 *
 * Usage:
 *   node christmas-card/scripts/export-video.js [--card <path>] [--output <path>] [--music <path> | --no-music]
 *
 * Reads `christmas-card/assets/card.json` by default, muxes `christmas-card/assets/bgm.mp3`
 * when enabled, and writes a phone-ready `.mp4` directly into `christmas-card/cards/`.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const WIDTH = 720;
const HEIGHT = 1280;
const FPS = 30;
const BASE_DURATION_SEC = 10.0;

const DEFAULT_CARD = {
  to: 'Dear Friend,',
  greeting: 'Merry Christmas',
  message:
    'Wishing you a calm, cozy Christmas filled with good conversations, unhurried mornings, and bright ideas for the year ahead.\n\nMake this card your own—edit it right here or ask your agent in chat to personalize a copy for someone you care about.',
  from: 'The StashBase Team',
  theme: 'winter-pine',
  music: true,
};

const THEME_PALETTES = {
  'winter-pine': {
    bgTop: [6, 25, 16],
    bgMid: [14, 51, 34],
    bgBot: [3, 11, 7],
    scrimRgb: [3, 12, 8],
    gold: [230, 204, 138],
    foliage: [
      [86, 206, 138],
      [248, 224, 148],
      [255, 250, 232],
      [134, 226, 174],
    ],
    ribbon: [255, 228, 136],
    ornaments: [
      [255, 224, 128],
      [246, 252, 246],
      [246, 118, 106],
    ],
    star: [255, 238, 174],
    halo: [116, 216, 158, 0.11],
  },
  'classic-crimson': {
    bgTop: [36, 7, 10],
    bgMid: [72, 14, 19],
    bgBot: [16, 3, 4],
    scrimRgb: [16, 4, 6],
    gold: [235, 198, 113],
    foliage: [
      [255, 214, 118],
      [248, 190, 82],
      [255, 244, 206],
      [82, 194, 122],
    ],
    ribbon: [255, 238, 170],
    ornaments: [
      [255, 116, 98],
      [255, 236, 168],
      [255, 250, 236],
    ],
    star: [255, 246, 202],
    halo: [255, 196, 92, 0.12],
  },
  'cozy-parchment': {
    bgTop: [32, 19, 10],
    bgMid: [61, 37, 21],
    bgBot: [16, 9, 4],
    scrimRgb: [16, 9, 4],
    gold: [239, 201, 122],
    foliage: [
      [255, 214, 126],
      [242, 180, 90],
      [255, 244, 206],
      [134, 202, 138],
    ],
    ribbon: [255, 232, 160],
    ornaments: [
      [255, 142, 94],
      [255, 238, 180],
      [255, 250, 236],
    ],
    star: [255, 246, 196],
    halo: [248, 192, 96, 0.12],
  },
  'midnight-gold': {
    bgTop: [6, 12, 28],
    bgMid: [18, 34, 69],
    bgBot: [3, 6, 16],
    scrimRgb: [4, 8, 18],
    gold: [240, 208, 126],
    foliage: [
      [255, 224, 136],
      [150, 214, 255],
      [255, 248, 212],
      [246, 200, 96],
    ],
    ribbon: [255, 242, 180],
    ornaments: [
      [255, 246, 196],
      [214, 238, 255],
      [255, 182, 112],
    ],
    star: [255, 250, 222],
    halo: [140, 192, 255, 0.12],
  },
};

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--card' && argv[i + 1]) args.card = argv[++i];
    else if (argv[i] === '--output' && argv[i + 1]) args.output = argv[++i];
    else if (argv[i] === '--music' && argv[i + 1]) args.music = argv[++i];
    else if (argv[i] === '--no-music') args.noMusic = true;
  }
  return args;
}

function recipientSlug(toLine) {
  const cleaned = String(toLine || '')
    .replace(/^\s*(dear|to|for)\s+/i, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned && cleaned !== 'friend' ? `${cleaned}-christmas-card` : 'christmas-card';
}

function findExecutable(names) {
  for (const name of names) {
    const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      encoding: 'utf8',
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/)[0];
    }
  }
  return null;
}

// Deterministic PRNG so exported videos are crisp and reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildParticles() {
  const rand = mulberry32(20261225);
  const list = [];
  for (let i = 0; i < 360; i++) {
    const t = i / 360;
    const arm = i % 2 === 0 ? 0 : Math.PI;
    list.push({
      kind: 'ribbon',
      t,
      baseAngle: t * Math.PI * 2 * 7.0 + arm,
      radius: Math.pow(t, 0.88) * 0.46 + (rand() - 0.5) * 0.016,
      y: t,
      size: 1.4 + (1 - t * 0.3) * 1.4 + rand() * 0.8,
      phase: rand() * Math.PI * 2,
      speed: 1.6 + rand() * 2.2,
      colorIndex: i % 4,
      arriveAt: (1 - t) * 1.45,
    });
  }
  for (let i = 0; i < 440; i++) {
    const t = Math.pow(rand(), 0.72);
    const maxR = Math.pow(t, 0.9) * 0.46;
    list.push({
      kind: 'body',
      t,
      baseAngle: rand() * Math.PI * 2,
      radius: maxR * (0.3 + rand() * 0.72),
      y: t,
      size: 0.95 + rand() * 1.6,
      phase: rand() * Math.PI * 2,
      speed: 1.2 + rand() * 2.4,
      colorIndex: Math.floor(rand() * 4),
      arriveAt: (1 - t) * 1.5 + rand() * 0.25,
    });
  }
  for (let i = 0; i < 36; i++) {
    const t = 0.12 + (i / 36) * 0.84;
    list.push({
      kind: 'ornament',
      t,
      baseAngle: i * 2.39996,
      radius: Math.pow(t, 0.88) * 0.45,
      y: t,
      size: 2.7 + rand() * 1.5,
      phase: rand() * Math.PI * 2,
      speed: 1.9 + rand() * 1.8,
      colorIndex: i % 3,
      arriveAt: (1 - t) * 1.55 + 0.15,
    });
  }
  return list;
}

function buildFlakes() {
  const rand = mulberry32(20261226);
  const flakes = [];
  for (let i = 0; i < 52; i++) {
    flakes.push({
      x: rand() * WIDTH,
      y: rand() * HEIGHT,
      r: (0.9 + rand() * 1.8) * (WIDTH / 420),
      vy: (0.24 + rand() * 0.52) * (WIDTH / 420) * 1.8,
      vx: (rand() - 0.5) * 0.22 * (WIDTH / 420) * 1.8,
      phase: rand() * Math.PI * 2,
      gold: rand() < 0.5,
      alpha: 0.24 + rand() * 0.48,
    });
  }
  return flakes;
}

function buildBackdrop(pal) {
  const buf = new Uint8Array(WIDTH * HEIGHT * 4);
  const cx = WIDTH * 0.5;
  const cy = HEIGHT * 0.36;
  const maxR = HEIGHT * 0.78;
  const haloCx = WIDTH * 0.5;
  const haloCy = HEIGHT * (0.088 + 0.41 * 0.48);
  const haloR = Math.min(WIDTH * 0.68, HEIGHT * 0.41 * 0.74) * 0.88;

  for (let y = 0; y < HEIGHT; y++) {
    const dy = y - cy;
    const hdy = y - haloCy;
    // Lower dark twilight scrim matching index.html
    let scrimAlpha = 0;
    const yNorm = y / HEIGHT;
    if (yNorm > 0.34) {
      const s = (yNorm - 0.34) / 0.66;
      if (s < 0.32) scrimAlpha = (s / 0.32) * 0.45;
      else if (s < 0.65) scrimAlpha = 0.45 + ((s - 0.32) / 0.33) * 0.39;
      else scrimAlpha = 0.84 + ((s - 0.65) / 0.35) * 0.1;
    }

    for (let x = 0; x < WIDTH; x++) {
      const dx = x - cx;
      const dist = Math.min(1, Math.hypot(dx, dy) / maxR);
      let r;
      let g;
      let b;
      if (dist < 0.54) {
        const u = dist / 0.54;
        r = pal.bgMid[0] + (pal.bgTop[0] - pal.bgMid[0]) * u;
        g = pal.bgMid[1] + (pal.bgTop[1] - pal.bgMid[1]) * u;
        b = pal.bgMid[2] + (pal.bgTop[2] - pal.bgMid[2]) * u;
      } else {
        const u = (dist - 0.54) / 0.46;
        r = pal.bgTop[0] + (pal.bgBot[0] - pal.bgTop[0]) * u;
        g = pal.bgTop[1] + (pal.bgBot[1] - pal.bgTop[1]) * u;
        b = pal.bgTop[2] + (pal.bgBot[2] - pal.bgTop[2]) * u;
      }

      // Subtle tree halo
      const hDist = Math.hypot(x - haloCx, hdy) / haloR;
      if (hDist < 1) {
        const ha = (1 - hDist) * (1 - hDist) * pal.halo[3];
        r = Math.min(255, r + pal.halo[0] * ha);
        g = Math.min(255, g + pal.halo[1] * ha);
        b = Math.min(255, b + pal.halo[2] * ha);
      }

      // Apply lower dark scrim
      if (scrimAlpha > 0) {
        const inv = 1 - scrimAlpha;
        r = r * inv + pal.scrimRgb[0] * scrimAlpha;
        g = g * inv + pal.scrimRgb[1] * scrimAlpha;
        b = b * inv + pal.scrimRgb[2] * scrimAlpha;
      }

      const idx = (y * WIDTH + x) * 4;
      buf[idx] = r | 0;
      buf[idx + 1] = g | 0;
      buf[idx + 2] = b | 0;
      buf[idx + 3] = 255;
    }
  }

  // Subtle double gold border
  const drawRect = (inset, thickness, alpha) => {
    const x0 = inset;
    const y0 = inset;
    const x1 = WIDTH - 1 - inset;
    const y1 = HEIGHT - 1 - inset;
    const inv = 1 - alpha;
    const blendPx = (px, py) => {
      const idx = (py * WIDTH + px) * 4;
      buf[idx] = (buf[idx] * inv + pal.gold[0] * alpha) | 0;
      buf[idx + 1] = (buf[idx + 1] * inv + pal.gold[1] * alpha) | 0;
      buf[idx + 2] = (buf[idx + 2] * inv + pal.gold[2] * alpha) | 0;
    };
    for (let t = 0; t < thickness; t++) {
      for (let x = x0; x <= x1; x++) {
        blendPx(x, y0 + t);
        blendPx(x, y1 - t);
      }
      for (let y = y0 + thickness; y <= y1 - thickness; y++) {
        blendPx(x0 + t, y);
        blendPx(x1 - t, y);
      }
    }
  };
  drawRect(24, 2, 0.3);
  drawRect(32, 1, 0.14);
  return buf;
}

// Pre-render an additive glow + crisp core sprite of radius R.
function makeGlowSprite(radius) {
  const r = Math.max(2, Math.ceil(radius));
  const size = r * 2 + 1;
  const glow = new Float32Array(size * size);
  const core = new Float32Array(size * size);
  const coreR = Math.max(1.0, radius * 0.26);
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const d = Math.hypot(dx, dy);
      const idx = (dy + r) * size + (dx + r);
      if (d <= radius) {
        const u = 1 - d / radius;
        glow[idx] = u * u * 0.85;
      }
      if (d <= coreR) {
        const c = 1 - d / coreR;
        core[idx] = Math.min(1, c * 1.4);
      }
    }
  }
  return { r, size, glow, core };
}

function stampParticle(buf, cx, cy, sprite, rgb, alpha) {
  if (alpha <= 0.01) return;
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  const { r, size, glow, core } = sprite;
  const xStart = Math.max(0, ix - r);
  const xEnd = Math.min(WIDTH - 1, ix + r);
  const yStart = Math.max(0, iy - r);
  const yEnd = Math.min(HEIGHT - 1, iy + r);
  const cr = rgb[0];
  const cg = rgb[1];
  const cb = rgb[2];

  for (let y = yStart; y <= yEnd; y++) {
    const sy = (y - iy + r) * size;
    const row = y * WIDTH;
    for (let x = xStart; x <= xEnd; x++) {
      const si = sy + (x - ix + r);
      const g = glow[si];
      if (g <= 0) continue;
      const c = core[si];
      const ga = g * alpha;
      const ca = c * alpha;
      const idx = (row + x) * 4;
      const nr = buf[idx] + cr * ga + 255 * ca;
      const ng = buf[idx + 1] + cg * ga + 253 * ca;
      const nb = buf[idx + 2] + cb * ga + 240 * ca;
      buf[idx] = nr > 255 ? 255 : nr | 0;
      buf[idx + 1] = ng > 255 ? 255 : ng | 0;
      buf[idx + 2] = nb > 255 ? 255 : nb | 0;
    }
  }
}

function drawFlareCross(buf, cx, cy, armLen, rgb, alpha) {
  if (alpha <= 0.02) return;
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  const len = Math.max(2, Math.round(armLen));
  const addPx = (x, y, a) => {
    if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return;
    const idx = (y * WIDTH + x) * 4;
    const nr = buf[idx] + (rgb[0] * 0.5 + 128) * a;
    const ng = buf[idx + 1] + (rgb[1] * 0.5 + 126) * a;
    const nb = buf[idx + 2] + (rgb[2] * 0.5 + 115) * a;
    buf[idx] = nr > 255 ? 255 : nr | 0;
    buf[idx + 1] = ng > 255 ? 255 : ng | 0;
    buf[idx + 2] = nb > 255 ? 255 : nb | 0;
  };
  for (let d = -len; d <= len; d++) {
    const falloff = (1 - Math.abs(d) / (len + 1)) * alpha;
    addPx(ix + d, iy, falloff);
    addPx(ix, iy + d, falloff);
  }
}

// Rasterize the text layers ONCE via Python Pillow so both English handwritten script
// and Chinese calligraphy render identically to index.html with drop shadows.
function renderTextLayersWithPython(pythonBin, card, pal) {
  const pyScript = `
import json, math, os, sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont

payload = json.loads(sys.stdin.read())
card = payload["card"]
gold = tuple(payload["gold"])
W, H = payload["width"], payload["height"]

def has_cjk(text):
    return any("\\u4e00" <= ch <= "\\u9fff" or "\\u3000" <= ch <= "\\u303f" for ch in text)

def pick_font(candidates, size):
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

SCRIPT_LATIN = [
    "/System/Library/Fonts/Supplemental/SnellRoundhand.ttc",
    "/System/Library/Fonts/Supplemental/Apple Chancery.ttf",
    "/System/Library/Fonts/Supplemental/Bradley Hand Bold.ttf",
    "/System/Library/Fonts/Supplemental/Brush Script.ttf",
    "C:\\\\Windows\\\\Fonts\\\\seguisb.ttf",
    "C:\\\\Windows\\\\Fonts\\\\Gabriola.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf",
]
SERIF_LATIN = [
    "/System/Library/Fonts/Supplemental/Georgia Italic.ttf",
    "/System/Library/Fonts/Supplemental/Baskerville.ttc",
    "/System/Library/Fonts/Supplemental/Georgia.ttf",
    "C:\\\\Windows\\\\Fonts\\\\georgiai.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf",
]
CJK_FONTS = [
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "C:\\\\Windows\\\\Fonts\\\\simkai.ttf",
    "C:\\\\Windows\\\\Fonts\\\\simsun.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
]

def font_for(text, kind, size):
    if has_cjk(text):
        return pick_font(CJK_FONTS + SERIF_LATIN, size)
    return pick_font((SCRIPT_LATIN if kind == "script" else SERIF_LATIN) + CJK_FONTS, size)

def wrap_lines(draw, text, font, max_w):
    lines = []
    cur = ""
    tokens = []
    i = 0
    while i < len(text):
        ch = text[i]
        if "\\u4e00" <= ch <= "\\u9fff" or "\\u3000" <= ch <= "\\u303f":
            tokens.append(ch)
            i += 1
        else:
            j = i
            while j < len(text) and not text[j].isspace() and not ("\\u4e00" <= text[j] <= "\\u9fff"):
                j += 1
            while j < len(text) and text[j].isspace():
                j += 1
            tokens.append(text[i:j])
            i = j
    for tok in tokens:
        nxt = cur + tok
        bbox = draw.textbbox((0, 0), nxt.rstrip(), font=font)
        if cur and (bbox[2] - bbox[0]) > max_w:
            lines.append(cur.rstrip())
            cur = tok.lstrip()
        else:
            cur = nxt
    if cur.strip():
        lines.append(cur.rstrip())
    return lines or [""]

def render_layer(draw_fn):
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw_fn(ImageDraw.Draw(img), ImageDraw.Draw(shadow), img)
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=6))
    composed = Image.alpha_composite(shadow, img)
    bbox = composed.getbbox()
    if not bbox:
        return None
    crop = composed.crop(bbox)
    return {
        "x": bbox[0],
        "y": bbox[1],
        "w": crop.width,
        "h": crop.height,
        "bytes": crop.tobytes("raw", "RGBA"),
    }

measure_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
measure_draw = ImageDraw.Draw(measure_img)

import re
paragraphs = [p.strip() for p in re.split(r"\\r?\\n(?:\\s*\\r?\\n)+", card["message"]) if p.strip()]
body_font = font_for(card["message"], "serif", 27)
wrapped_paras = [wrap_lines(measure_draw, p, body_font, W - 120) for p in paragraphs]
line_h = 43
msg_height = sum(len(lines) * line_h + 18 for lines in wrapped_paras)
cursor_y = max(int(H * 0.50), H - 104 - msg_height - 154)

layers = []

# 1. Year stamp
year_font = pick_font(SERIF_LATIN, 20)
def draw_year(d, s, _img):
    s.text((W // 2, 56), "2 0 2 6", font=year_font, fill=(0, 0, 0, 220), anchor="mm")
    d.text((W // 2, 54), "2 0 2 6", font=year_font, fill=gold + (245,), anchor="mm")
yr = render_layer(draw_year)
if yr:
    layers.append({"start": 0.85, "dur": 0.9, "rise": 18, "layer": yr})

# 2. To line
to_y = cursor_y
to_font = font_for(card["to"], "script", 40)
if card["to"]:
    def draw_to(d, s, _img):
        s.text((W // 2, to_y + 2), card["to"], font=to_font, fill=(0, 0, 0, 235), anchor="mm")
        d.text((W // 2, to_y), card["to"], font=to_font, fill=(255, 255, 255, 255), anchor="mm")
    l = render_layer(draw_to)
    if l:
        layers.append({"start": 1.35, "dur": 0.95, "rise": 22, "layer": l})
cursor_y += 66

# 3. Greeting headline
greet_y = cursor_y
greet_font = font_for(card["greeting"], "script", 68 if not has_cjk(card["greeting"]) else 56)
if card["greeting"]:
    def draw_greet(d, s, _img):
        s.text((W // 2, greet_y + 3), card["greeting"], font=greet_font, fill=(0, 0, 0, 240), anchor="mm")
        d.text((W // 2, greet_y), card["greeting"], font=greet_font, fill=(255, 249, 226, 255), anchor="mm")
    l = render_layer(draw_greet)
    if l:
        layers.append({"start": 1.85, "dur": 1.05, "rise": 26, "layer": l})
cursor_y += 58

# 4. Message paragraphs
para_start = 2.65
for lines in wrapped_paras:
    base_y = cursor_y
    def make_draw_para(para_lines, y0):
        def draw_para(d, s, _img):
            for idx, line in enumerate(para_lines):
                yy = y0 + idx * line_h
                s.text((W // 2, yy + 2), line, font=body_font, fill=(0, 0, 0, 245), anchor="mm")
                d.text((W // 2, yy), line, font=body_font, fill=(255, 255, 255, 248), anchor="mm")
        return draw_para
    l = render_layer(make_draw_para(lines, base_y))
    if l:
        layers.append({"start": para_start, "dur": 1.0, "rise": 22, "layer": l})
    cursor_y += len(lines) * line_h + 18
    para_start += 0.95

# 5. Flourish (drawn 4-point gold star + hairlines so it never shows a missing glyph) & signature
sig_y = cursor_y
from_font = font_for(card["from"], "script", 40)
def draw_sig(d, s, _img):
    cy = sig_y + 10
    cx = W // 2
    star_pts = [
        (cx, cy - 7), (cx + 2, cy - 2),
        (cx + 7, cy), (cx + 2, cy + 2),
        (cx, cy + 7), (cx - 2, cy + 2),
        (cx - 7, cy), (cx - 2, cy - 2),
    ]
    d.line([(cx - 46, cy), (cx - 16, cy)], fill=(236, 206, 132, 185), width=1)
    d.line([(cx + 16, cy), (cx + 46, cy)], fill=(236, 206, 132, 185), width=1)
    d.polygon(star_pts, fill=(248, 222, 148, 255))
    if card["from"]:
        s.text((W // 2, sig_y + 62), card["from"], font=from_font, fill=(0, 0, 0, 235), anchor="mm")
        d.text((W // 2, sig_y + 60), card["from"], font=from_font, fill=(255, 255, 255, 255), anchor="mm")
l = render_layer(draw_sig)
if l:
    layers.append({"start": para_start + 0.15, "dur": 0.95, "rise": 18, "layer": l})

meta = [{"start": item["start"], "dur": item["dur"], "rise": item["rise"], "x": item["layer"]["x"], "y": item["layer"]["y"], "w": item["layer"]["w"], "h": item["layer"]["h"], "len": len(item["layer"]["bytes"])} for item in layers]
header = json.dumps(meta).encode("utf-8") + b"\\n"
sys.stdout.buffer.write(header)
for item in layers:
    sys.stdout.buffer.write(item["layer"]["bytes"])
`;

  const res = spawnSync(pythonBin, ['-c', pyScript], {
    input: JSON.stringify({ card, gold: pal.gold, width: WIDTH, height: HEIGHT }),
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(res.stderr ? res.stderr.toString('utf8').trim() : 'Pillow text render failed');
  }
  const out = res.stdout;
  const nl = out.indexOf(10);
  if (nl < 0) throw new Error('Invalid text raster header');
  const meta = JSON.parse(out.subarray(0, nl).toString('utf8'));
  let offset = nl + 1;
  return meta.map((m) => {
    const data = out.subarray(offset, offset + m.len);
    offset += m.len;
    return { ...m, data };
  });
}

function compositeTextLayer(buf, layer, alpha, yOffset) {
  if (alpha <= 0.01) return;
  const { x: lx, y: ly, w, h, data } = layer;
  const dstY0 = Math.round(ly + yOffset);
  for (let row = 0; row < h; row++) {
    const dy = dstY0 + row;
    if (dy < 0 || dy >= HEIGHT) continue;
    const srcRow = row * w * 4;
    const dstRow = (dy * WIDTH + lx) * 4;
    for (let col = 0; col < w; col++) {
      const si = srcRow + col * 4;
      const sa = data[si + 3];
      if (sa === 0) continue;
      const a = (sa / 255) * alpha;
      const inv = 1 - a;
      const di = dstRow + col * 4;
      buf[di] = (buf[di] * inv + data[si] * a) | 0;
      buf[di + 1] = (buf[di + 1] * inv + data[si + 1] * a) | 0;
      buf[di + 2] = (buf[di + 2] * inv + data[si + 2] * a) | 0;
    }
  }
}

async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const scriptDir = __dirname;
  const moduleDir = path.resolve(scriptDir, '..');
  const cardPath = path.resolve(args.card || path.join(moduleDir, 'assets', 'card.json'));

  const ffmpegBin = findExecutable(['ffmpeg']);
  if (!ffmpegBin) {
    console.error('MISSING_DEPENDENCY: ffmpeg is not installed on PATH.');
    process.exit(2);
  }
  const pythonBin = findExecutable(['python3', 'python']);
  if (!pythonBin) {
    console.error('MISSING_DEPENDENCY: python3 is not installed on PATH.');
    process.exit(2);
  }
  const pilCheck = spawnSync(pythonBin, ['-c', 'import PIL'], { stdio: 'ignore' });
  if (pilCheck.status !== 0) {
    console.error('MISSING_DEPENDENCY: Python Pillow (PIL) is not installed.');
    process.exit(2);
  }

  let rawCard = {};
  if (fs.existsSync(cardPath)) {
    rawCard = JSON.parse(fs.readFileSync(cardPath, 'utf8'));
  }
  const card = { ...DEFAULT_CARD, ...rawCard };
  const pal = THEME_PALETTES[card.theme] || THEME_PALETTES['winter-pine'];

  const cardsDir = path.join(moduleDir, 'cards');
  const outputPath = path.resolve(
    args.output || path.join(cardsDir, `${recipientSlug(card.to)}.mp4`),
  );
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  // 1. Rasterize text layers once via Pillow (~80ms)
  const textLayers = renderTextLayersWithPython(pythonBin, card, pal);

  // 2. Precompute static backdrop + glow sprites (~20ms)
  const backdrop = buildBackdrop(pal);
  const sprites = [
    makeGlowSprite(5),
    makeGlowSprite(8),
    makeGlowSprite(11),
    makeGlowSprite(15),
    makeGlowSprite(22),
  ];
  const starSprite = makeGlowSprite(36);
  const particles = buildParticles();
  const flakes = buildFlakes();

  const paragraphs = card.message
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
  const totalDurationSec = Math.max(BASE_DURATION_SEC, 4.4 + paragraphs.length * 1.0 + 1.6);
  const totalFrames = Math.round(totalDurationSec * FPS);
  const exactDurationSec = totalFrames / FPS;

  const musicEnabled = !args.noMusic && card.music !== false;
  const musicPath = args.music
    ? path.resolve(args.music)
    : path.join(moduleDir, 'assets', 'bgm.mp3');
  const hasMusic = musicEnabled && fs.existsSync(musicPath);

  // 3. Spawn ffmpeg to encode streamed 720x1280 RGBA frames (+ optional AAC music) into H.264 MP4
  const ffArgs = [
    '-y',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-s',
    `${WIDTH}x${HEIGHT}`,
    '-r',
    String(FPS),
    '-i',
    'pipe:0',
  ];
  if (hasMusic) {
    const fadeIn = Math.min(0.35, exactDurationSec * 0.15).toFixed(2);
    const fadeOut = Math.min(1.2, exactDurationSec * 0.25);
    const fadeOutStart = Math.max(0, exactDurationSec - fadeOut).toFixed(2);
    ffArgs.push(
      '-stream_loop',
      '-1',
      '-i',
      musicPath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-t',
      exactDurationSec.toFixed(3),
      '-af',
      `volume=0.55,afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeOutStart}:d=${fadeOut.toFixed(2)}`,
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-shortest',
    );
  }
  ffArgs.push(
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '19',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outputPath,
  );
  const ff = spawn(ffmpegBin, ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });

  let ffErr = '';
  let ffClosed = false;
  ff.stdin.on('error', () => {
    ffClosed = true;
  });
  ff.stderr.on('data', (chunk) => {
    ffErr += chunk.toString('utf8');
  });

  const frame = new Uint8Array(WIDTH * HEIGHT * 4);
  const scaleUnit = WIDTH / 420;
  const cx = WIDTH * 0.5;
  const topY = HEIGHT * 0.088;
  const treeH = HEIGHT * 0.41;
  const treeW = Math.min(WIDTH * 0.68, treeH * 0.74);
  const bursts = [];
  let starIgnited = false;
  const burstRand = mulberry32(20261227);

  for (let f = 0; f < totalFrames; f++) {
    const elapsed = f / FPS;
    const rot = elapsed * 0.38;

    frame.set(backdrop);

    // Draw 3D rotating golden spiral tree
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      const localProgress = Math.max(0, Math.min(1, (elapsed - p.arriveAt * 0.65) / 0.85));
      if (localProgress <= 0) continue;
      const ease = 1 - Math.pow(1 - localProgress, 3);
      const swirl = (1 - ease) * 2.2;
      const ang = p.baseAngle + rot + swirl;
      const radiusScale = ease * (0.85 + 0.15 * ease);
      const x3 = Math.cos(ang) * p.radius * treeW * radiusScale;
      const z3 = Math.sin(ang) * p.radius * treeW * radiusScale;
      const depth = (z3 / (treeW * 0.55) + 1) * 0.5;
      const scale = (0.64 + depth * 0.56) * scaleUnit;
      const sx = cx + x3 * (0.64 + depth * 0.56);
      const riseOffset = (1 - ease) * 42 * scaleUnit;
      const sy = topY + p.y * treeH + riseOffset + Math.sin(ang) * p.radius * 18 * scaleUnit;
      const twinkle = 0.55 + 0.45 * Math.sin(elapsed * p.speed + p.phase);

      let rgb;
      if (p.kind === 'ribbon') rgb = pal.ribbon;
      else if (p.kind === 'ornament') rgb = pal.ornaments[p.colorIndex];
      else rgb = pal.foliage[p.colorIndex];

      const alpha =
        ease * (0.22 + depth * 0.78) * (p.kind === 'ribbon' ? 0.74 + twinkle * 0.26 : twinkle);
      const rad = p.size * scale * (p.kind === 'ornament' ? 2.4 : 1.7);
      const spriteIdx = rad < 6.5 ? 0 : rad < 9.5 ? 1 : rad < 13 ? 2 : rad < 18 ? 3 : 4;
      stampParticle(frame, sx, sy, sprites[spriteIdx], rgb, alpha);

      if (
        (p.kind === 'ornament' && depth > 0.55 && twinkle > 0.74) ||
        (p.kind === 'ribbon' && depth > 0.8 && twinkle > 0.91)
      ) {
        drawFlareCross(frame, sx, sy, rad * 1.1, rgb, alpha * 0.75);
      }
    }

    // Crowning golden star & ignition burst
    const starProgress = Math.max(0, Math.min(1, (elapsed - 1.2) / 0.55));
    if (starProgress > 0) {
      const starY = topY - 4 * scaleUnit;
      if (!starIgnited) {
        starIgnited = true;
        for (let i = 0; i < 36; i++) {
          const ang = (Math.PI * 2 * i) / 36 + (burstRand() - 0.5) * 0.35;
          const spd = (1.3 + burstRand() * 4.2) * scaleUnit;
          bursts.push({
            x: cx,
            y: starY,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd - 0.6 * scaleUnit,
            life: 1,
            decay: 0.025 + burstRand() * 0.02,
          });
        }
      }
      const starEase = 1 - Math.pow(1 - starProgress, 3);
      const starPulse = (0.86 + 0.14 * Math.sin(elapsed * 3.1)) * starEase;
      stampParticle(frame, cx, starY, starSprite, pal.star, starPulse * 0.98);
      drawFlareCross(frame, cx, starY, 34 * starPulse * scaleUnit, pal.star, starPulse * 0.95);
    }

    // Starburst sparks
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i];
      b.x += b.vx;
      b.y += b.vy;
      b.vy += 0.06 * scaleUnit;
      b.vx *= 0.975;
      b.life -= b.decay;
      if (b.life <= 0) {
        bursts.splice(i, 1);
        continue;
      }
      stampParticle(frame, b.x, b.y, sprites[1], pal.star, b.life * 0.9);
    }

    // Drifting snow & stardust
    for (let i = 0; i < flakes.length; i++) {
      const fl = flakes[i];
      fl.phase += 0.028;
      fl.y += fl.vy;
      fl.x += fl.vx + Math.sin(fl.phase) * 0.4 * scaleUnit;
      if (fl.y > HEIGHT + 8) fl.y = -8;
      if (fl.x > WIDTH + 8) fl.x = -8;
      if (fl.x < -8) fl.x = WIDTH + 8;
      const tw = 0.6 + 0.4 * Math.sin(elapsed * 2.3 + fl.phase);
      const rgb = fl.gold ? [255, 226, 148] : [255, 250, 242];
      stampParticle(frame, fl.x, fl.y, sprites[0], rgb, fl.alpha * tw * 0.85);
    }

    // Composite staggered handwritten text layers
    for (let i = 0; i < textLayers.length; i++) {
      const layer = textLayers[i];
      const raw = Math.max(0, Math.min(1, (elapsed - layer.start) / layer.dur));
      if (raw <= 0) continue;
      const ease = 1 - Math.pow(1 - raw, 3);
      compositeTextLayer(frame, layer, ease, (1 - ease) * layer.rise);
    }

    if (ffClosed) break;
    if (!ff.stdin.write(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength))) {
      await new Promise((resolve) => ff.stdin.once('drain', resolve));
    }
  }

  ff.stdin.end();
  const exitCode = await new Promise((resolve) => ff.on('close', resolve));
  if (exitCode !== 0) {
    console.error('ffmpeg failed:', ffErr.slice(-600));
    process.exit(1);
  }

  const stat = fs.statSync(outputPath);
  const secs = ((Date.now() - startedAt) / 1000).toFixed(2);
  const mb = (stat.size / (1024 * 1024)).toFixed(2);
  console.log(
    JSON.stringify({
      output: outputPath,
      width: WIDTH,
      height: HEIGHT,
      durationSec: Number(exactDurationSec.toFixed(1)),
      hasAudio: hasMusic,
      bytes: stat.size,
      sizeMB: Number(mb),
      elapsedSec: Number(secs),
    }),
  );
}

main().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
