"""Swooshes, flickers, buzzes and thuds for the cuts: made from scratch, or cut from a folder of sound files."""
import subprocess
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


# What each sound is for: words its file name may hold, and the seconds to keep before and after its loudest moment.
WANTED = {
    'swoosh': (('whoosh-fast', 'transition', 'cinematic-whoosh', 'whoosh', 'swoosh', 'swish'), .45, .3),
    'big swoosh': (('rocket', 'whoosh', 'swoosh'), .5, .55),
    'glitch': (('glitch', 'flicker', 'electric'), .2, .3),
    'hit': (('hard-hit', 'hit', 'slam'), .05, .4),
    'boom': (('impact', 'boom', 'thud'), .05, .9),
    'pop': (('interface-click', 'pop', 'click'), .02, .2),
    'click': (('select-click', 'click', 'pop'), .05, .3),
    'riser': (('riser',), 1.4, .12),
    'tick': (('ticking', 'clock'), None, None),
    'typing': (('typing', 'keyboard'), None, None),
    'heart': (('fast-heartbeat',), None, None),
}
# Long sounds that run quietly under a screen showing one of these icons.
UNDER = {
    'tick': {'stopwatch', 'hourglass-done', 'alarm-clock', 'watch', 'calendar'},
    'typing': {'laptop', 'speech-balloon', 'cloud', 'envelope'},
    'heart': {'locked', 'chains', 'police-car-light'},
}


def load(folder, ffmpeg):
    """The sounds of a folder by purpose, as {name: (samples, seconds before its loudest moment)}."""
    files = sorted(p for p in folder.iterdir() if p.suffix.lower() in ('.wav', '.mp3', '.aif', '.aiff', '.m4a', '.flac', '.ogg'))
    found = {}
    for purpose, (names, before, after) in WANTED.items():
        file = next((p for name in names for p in files if name in p.stem.lower().replace(' ', '-').replace('_', '-')), None)
        if file is None:
            continue
        raw = subprocess.run([ffmpeg, '-v', 'error', '-i', str(file), '-ac', '1', '-ar', str(RATE), '-f', 'f32le', '-'], capture_output=True, check=True).stdout
        sound = np.frombuffer(raw, np.float32).astype(float)
        if not len(sound) or not np.abs(sound).max():
            continue
        peak = 0
        if before is not None:
            peak = int(np.abs(sound).argmax())
            first = max(0, peak - int(before * RATE))
            sound = sound[first:peak + int(after * RATE)].copy()
            peak -= first
            fade = min(len(sound) - peak, int(after * RATE * .6))
            sound[len(sound) - fade:] *= np.linspace(1, 0, fade) ** 1.5
            rise = min(peak, int(before * RATE * .4)) if first else 0
            sound[:rise] *= np.linspace(0, 1, rise)
        found[purpose] = (sound, peak / RATE)
        print(f'sound for {purpose}: {file.name}')
    return found


def from_folder(add, found, beats, seconds):
    """Places a folder's sounds: a swoosh into each screen, a glitch on flashes, hits on stamps and big words."""
    def put(names, at, level):
        for name in names:
            if name in found:
                sound, lead = found[name]
                add(sound, at - lead, level)
                return

    for n, b in enumerate(beats):
        s, end = b['s'], beats[n + 1]['s'] if n + 1 < len(beats) else seconds
        if b.get('move'):
            put(('big swoosh', 'swoosh') if b['move'] in ('spin', 'twist') else ('swoosh', 'big swoosh'), s + .04, .8)
        elif n and beats[n - 1]['bg'] != 'real' and b['bg'] == 'real':
            put(('swoosh',), s, .4)  # back to the real shot, softly
        if b.get('fx') in ('flash', 'tint', 'bars'):
            put(('glitch',), s + .05, .6)
        keys = b.get('keys') or [s + .1]
        if b.get('stamp'):
            put(('hit', 'boom'), keys[-1] + .1, .9)
        if b.get('big'):
            put(('boom', 'hit'), keys[0], .8)
        for i, _ in enumerate(b.get('icons', [])):
            put(('click', 'pop'), keys[min(i, len(keys) - 1)], .35)
        for line in b['lines']:
            for w in line[1]:
                if b['bg'] != 'real' and len(w) > 2 and w[2]:
                    put(('pop', 'click'), w[1], .35)
        if b.get('punch'):
            put(('boom', 'hit'), b['punch'], 1.4)
            put(('swoosh', 'big swoosh'), b['punch'] - .1, .8)
        for hit in b['hits']:
            put(('hit', 'boom'), hit, .9)
        if n and b.get('tone') == 'accent':
            put(('riser',), s, .45)  # leads up to a turning point
        for name, icons in UNDER.items():
            if name in found and icons & set(b.get('icons', [])):
                bed = found[name][0][:max(0, int((end - s) * RATE))].copy()
                edge = min(len(bed) // 3, int(.15 * RATE))
                if edge:
                    bed[:edge] *= np.linspace(0, 1, edge)
                    bed[-edge:] *= np.linspace(1, 0, edge)
                    add(bed, s, .3)
                break


def make(beats, seconds, voice, path, folder=None, ffmpeg='ffmpeg'):
    """Writes the whole sound track, kept clearly under the voice."""
    rng = np.random.default_rng(4)
    found = load(folder, ffmpeg) if folder else {}
    total = int(seconds * RATE)
    track = np.zeros(total)

    def add(sound, at, level):
        sound = sound / max(1e-9, np.abs(sound).max()) * level
        i = int(at * RATE)
        if i < 0:
            sound, i = sound[-i:], 0
        sound = sound[:max(0, total - i)]
        track[i:i + len(sound)] += sound

    if found:
        from_folder(add, found, beats, seconds)
    for n, b in enumerate([] if found else beats):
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
        if b.get('punch'):
            add(thud(rng, .9, 70), b['punch'], 1.4)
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
