"""Swooshes, flickers, buzzes and thuds for the cuts, made from scratch so they are free to use."""
import wave

import numpy as np

RATE = 48000


def _band(noise, centre, width):
    """Noise whose pitch follows `centre` (Hz, one value per sample)."""
    low = band = 0.0
    out = np.empty(len(noise))
    f, q = 2 * np.sin(np.pi * np.minimum(centre, 9000) / RATE), width
    for i in range(len(noise)):
        low += f[i] * band
        high = noise[i] - low - q * band
        band += f[i] * high
        out[i] = band
    return out


def swoosh(rng, seconds=.5, start=350, top=3800):
    n = int(seconds * RATE)
    t = np.linspace(0, 1, n)
    hump = np.where(t < .42, t / .42, np.maximum(0, 1 - (t - .42) / .58))
    return _band(rng.standard_normal(n), start + (top - start) * hump ** 1.6, .55) * hump ** 2


def buzz(rng):
    """Bzz, bzz: two short electric bursts."""
    n = int(.3 * RATE)
    t = np.arange(n) / RATE
    tone = np.sign(np.sin(2 * np.pi * 110 * t)) * .5 + np.sign(np.sin(2 * np.pi * 223 * t)) * .3 + rng.standard_normal(n) * .25
    gate = ((t < .1) | ((t > .15) & (t < .27))).astype(float) * (.65 + .35 * np.sign(np.sin(2 * np.pi * 37 * t)))
    soft = np.ones(96) / 96
    return np.convolve(tone, np.ones(8) / 8, 'same') * np.convolve(gate, soft, 'same')


def flicker(rng):
    """A failing light: a handful of tiny crackles that thin out."""
    n = int(.34 * RATE)
    out = np.zeros(n)
    for at in np.sort(rng.random(11) ** 1.5 * .28):
        i, k = int(at * RATE), int(rng.uniform(.006, .02) * RATE)
        k = min(k, n - i)
        out[i:i + k] += rng.standard_normal(k) * np.exp(-np.arange(k) / (k / 4)) * rng.uniform(.5, 1)
    t = np.arange(n) / RATE
    return out + np.sin(2 * np.pi * 100 * t) * .12 * np.exp(-t * 9)


def thud(rng, seconds=.45, pitch=95):
    t = np.arange(int(seconds * RATE)) / RATE
    body = np.sin(2 * np.pi * (pitch * .5 * t + pitch * .06 * (1 - np.exp(-t * 28)))) * np.exp(-t * 11)
    click = rng.standard_normal(len(t)) * np.exp(-t * 320) * .35
    return body + click


def make(beats, seconds, voice, path):
    """Writes the whole sound track, kept clearly under the voice."""
    rng = np.random.default_rng(4)
    total = int(seconds * RATE)
    track = np.zeros(total)

    def add(sound, at, level):
        sound = sound / max(1e-9, np.abs(sound).max()) * level
        i = int(at * RATE)
        if i < 0:
            sound, i = sound[-i:], 0
        sound = sound[:max(0, total - i)]
        track[i:i + len(sound)] += sound

    for n, b in enumerate(beats):
        s = b['s']
        if b.get('move'):
            low = b['move'] in ('spin', 'twist')
            add(swoosh(rng, .62 if low else .46, 220 if low else 400, 2600 if low else 4300), s - .22, 1)
        elif n and beats[n - 1]['bg'] != 'real' and b['bg'] == 'real':
            add(swoosh(rng, .4, 300, 2600), s - .18, .55)  # back to the real shot, softly
        if b.get('fx') == 'bars':
            add(buzz(rng), s - .04, .5)
        if b.get('fx') in ('flash', 'tint'):
            add(flicker(rng), s, .6)
        for line in b['lines']:
            for w in line[1]:
                if b['bg'] != 'real' and len(w) > 2 and w[2]:
                    add(thud(rng, .2, 150), w[1], .3)
        for hit in b['hits']:
            add(thud(rng), hit, .95)
    with wave.open(str(voice)) as v:
        talk = np.frombuffer(v.readframes(v.getnframes()), np.int16).astype(float) / 32768
    loud = np.percentile(np.abs(talk), 99) if len(talk) else 0
    track *= .55 * (loud if loud > .02 else .4) / max(1e-9, np.percentile(np.abs(track[np.abs(track) > 1e-4]), 99) if track.any() else 1)
    with wave.open(str(path), 'wb') as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        f.writeframes((np.clip(track, -.9, .9) * 32767).astype(np.int16).tobytes())
