"""Makes the animated-caption layers for one talking clip and a Premiere timeline (XML) that stacks them.

  python make_layers.py --work FOLDER --beats beats.json --model rvm_resnet50_fp32.onnx --ffmpeg ffmpeg --chrome chrome

FOLDER holds speaker_a.mp4 (1080x1920), voice.wav and words.json. Everything made goes to FOLDER/layers.
Needs numpy and onnxruntime. Nothing is sent anywhere: the browser only talks to this program on 127.0.0.1.
"""
import argparse, difflib, http.server, json, os, re, shutil, subprocess, sys, tempfile, threading, urllib.parse
from pathlib import Path
from xml.sax.saxutils import escape

import plan as planning
import sounds

W, H = 1080, 1920
HEAD_TOP, HERE = 700, Path(__file__).resolve().parent
RATE, FPS = '24000/1001', 24000 / 1001
LAYERS = [('bg', '1 background'), ('clip', '1b video shot'), ('back', '2 shapes behind'), ('spk', '3 speaker'), ('front', '4 pictures'), ('text', '5 captions'), ('fx', '6 flashes and wipes')]


def norm(w):
    return re.sub(r'[^a-z0-9]', '', w.lower())


def find_words(data):
    """The [(word, start, end)] in whisper's output, whichever of the usual shapes it has."""
    found = []

    def walk(x):
        if isinstance(x, list):
            for y in x:
                walk(y)
        elif isinstance(x, dict):
            word = x.get('word', x.get('text', x.get('w')))
            start, end = x.get('start', x.get('s')), x.get('end', x.get('e'))
            if isinstance(word, str) and start is not None and end is not None and ' ' not in word.strip() and not x.get('words'):
                found.append((word.strip(), float(start), float(end)))
            else:
                for y in x.values():
                    walk(y)
    walk(data)
    found.sort(key=lambda w: w[1])
    return found


def time_beats(beats, heard, total):
    """Gives every caption word the time it is spoken. Words whisper spelled differently are placed between their neighbours."""
    # Matched letter by letter, because whisper often splits a word ("Car" + "rying") or spells a name its own way.
    words = [w for b in beats for line in b['lines'] for w in line[1]]
    a = [(c, i) for i, w in enumerate(words) for c in norm(w[0])]
    b = []
    for word, start, end in heard:
        letters = norm(word)
        b += [(c, start + (end - start) * n / len(letters)) for n, c in enumerate(letters)]
    times = [None] * len(words)
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, [c for c, _ in a], [c for c, _ in b], autojunk=False).get_opcodes():
        if tag in ('equal', 'replace'):
            for n in range(min(i2 - i1, j2 - j1)):
                word = a[i1 + n][1]
                if times[word] is None:
                    times[word] = b[j1 + n][1]
    guessed = [words[i][0] for i, t in enumerate(times) if t is None]
    known = [-1] + [i for i, t in enumerate(times) if t is not None] + [len(times)]
    at = lambda i: 0.0 if i < 0 else total if i >= len(times) else times[i]
    for lo, hi in zip(known, known[1:]):
        t0, t1 = at(lo), at(hi)
        for i in range(lo + 1, hi):
            times[i] = t0 + (t1 - t0) * (i - lo) / (hi - lo)
    left, out = iter(times), []
    for n, beat in enumerate(beats):
        lines = [[size, [[w[0], next(left)] + w[1:] for w in line]] for size, line in beat['lines']]
        spoken = [w for _, line in lines for w in line]
        keys = [spoken[k][1] for k in beat.get('keys', [])]
        frame = 0 if n == 0 else round(beat.get('start', max(0, spoken[0][1] - 0.06)) * FPS)
        out.append({**beat, 'lines': lines, 'keys': keys, 'hits': keys if beat.get('hit') else [], 's': frame / FPS, 'frame': frame})
    if any(q['frame'] <= p['frame'] for p, q in zip(out, out[1:])):
        sys.exit('The beats are not in order; check words.json: ' + str([b['frame'] for b in out]))
    return out, guessed


def cut_out(args, frames, cuts, out):
    """Cuts the speaker out of every frame as black-and-white PNGs, and works out where to place each shot."""
    import numpy as np
    import onnxruntime as ort
    out.mkdir()
    net = ort.InferenceSession(str(args.model), providers=['CPUExecutionProvider'])
    read = subprocess.Popen([args.ffmpeg, '-v', 'error', '-i', str(args.work / 'speaker_a.mp4'), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], stdout=subprocess.PIPE)
    write = subprocess.Popen([args.ffmpeg, '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{W}x{H}', '-i', '-', '-start_number', '0', '-compression_level', '1', str(out / '%d.png')], stdin=subprocess.PIPE)
    ramp = np.arange(256) / 255
    curve = (np.clip((ramp - .5) * 1.18 + .52, 0, 1) * 255).astype(np.uint8)
    state, heads, last = [np.zeros((1, 1, 1, 1), np.float32)] * 4, [], None
    for f in range(frames):
        raw = read.stdout.read(W * H * 3)
        if len(raw) < W * H * 3:
            if last is None:
                sys.exit('speaker_a.mp4 could not be read as 1080x1920 frames')
            write.stdin.write(last)
            heads.append(heads[-1])
            continue
        if f in cuts:
            state = [np.zeros((1, 1, 1, 1), np.float32)] * 4
        src = np.frombuffer(raw, np.uint8).reshape(H, W, 3).transpose(2, 0, 1)[None].astype(np.float32) / 255
        fgr, pha, *state = net.run(None, {'src': src, 'r1i': state[0], 'r2i': state[1], 'r3i': state[2], 'r4i': state[3], 'downsample_ratio': np.array([.4], np.float32)})
        alpha = (np.clip((pha[0, 0] - .04) / .92, 0, 1) * 255).astype(np.uint8)
        grey = curve[(np.clip(fgr[0, 0] * .35 + fgr[0, 1] * .5 + fgr[0, 2] * .15, 0, 1) * 255).astype(np.uint8)]
        last = np.dstack([grey, grey, grey, alpha]).tobytes()
        write.stdin.write(last)
        solid = alpha > 128
        rows = np.flatnonzero(solid.sum(1) > 40)
        if len(rows):
            cols = np.flatnonzero(solid[rows[0]:rows[0] + 220].any(0))
            heads.append((int(rows[0]), float(cols.mean())))
        else:
            heads.append(heads[-1] if heads else (200, W / 2))
        if f % 50 == 0:
            print(f'cut-out {f}/{frames}', flush=True)
    write.stdin.close()
    if write.wait():
        sys.exit('ffmpeg could not write the cut-out')
    read.stdout.close()
    boxes, edges = [], [0] + sorted(c for c in cuts if 0 < c < frames) + [frames]
    for a, b in zip(edges, edges[1:]):
        top, cx = float(np.median([h[0] for h in heads[a:b]])), float(np.median([h[1] for h in heads[a:b]]))
        scale = min(1.25, max(1, (W / 2) / max(1, min(cx, W - cx))))
        x = min(0, max(W - W * scale, W / 2 - cx * scale))
        y = max(H - H * scale, HEAD_TOP - top * scale)
        boxes += [[x, y, W * scale, H * scale]] * (b - a)
        print(f'frames {a}-{b}: head top {top:.0f}, middle {cx:.0f}, placed at {x:.0f},{y:.0f} x{scale:.2f}')
    (out / 'boxes.json').write_text(json.dumps(boxes))
    return boxes


def video_shots(args, beats, frames, outdir, only=None):
    """Takes the frames of each beat's own video shot ("clip": {"file", "from"}), or of the real shot ("bg": "real")."""
    folder = outdir / 'clip'
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir()
    for b, end in zip(beats, [b['frame'] for b in beats[1:]] + [frames]):
        real = b['bg'] == 'real'
        if 'clip' not in b and not real or only and only not in b:
            continue
        count = end - b['frame']
        # the real shot is already in time with the voice; half a frame early lands on the right picture
        file, start = ('speaker_a.mp4', max(0, (b['frame'] - .5) / FPS)) if real else (b['clip']['file'], b['clip']['from'])
        subprocess.run([args.ffmpeg, '-v', 'error', '-ss', str(start), '-i', str(args.work / file), '-vf', f'fps={RATE},scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1', '-frames:v', str(count), '-start_number', str(b['frame']), '-compression_level', '1', str(folder / '%d.png')], check=True)
        missing = [f for f in range(b['frame'], end) if not (folder / f'{f}.png').exists()]
        if missing:
            sys.exit(f"{file} is too short for the beat {b['name']}: {len(missing)} of {count} frames missing")
        if b['lines']:
            b['bright'] = bright_behind(args.ffmpeg, [folder / f'{f}.png' for f in (b['frame'], b['frame'] + count // 2, end - 1)], b)
            print(f"{b['name']}: {'dark' if b['bright'] else 'white'} words on this shot")


def bright_behind(ffmpeg, pictures, beat):
    """Whether the shot is so bright where the caption lies that white words would disappear in it."""
    import numpy as np
    top = min(H - 100, int(beat['y']))
    high = min(H - top, int(sum(size * 1.02 + 12 for size, _ in beat['lines'])))
    grey = [np.frombuffer(subprocess.run([ffmpeg, '-v', 'error', '-i', str(p), '-vf', f'format=gray,crop={W - 120}:{high}:60:{top}', '-f', 'rawvideo', '-'], capture_output=True, check=True).stdout, np.uint8) for p in pictures]
    grey = np.concatenate(grey)
    return bool((grey > 200).mean() > .5 and (grey < 70).mean() < .15)


def serve(args, plan, outdir):
    """Opens layers.html in a hidden browser, which draws every frame and posts it back; ffmpeg writes the files."""
    jobs, running, state, finished = {j['name']: j for j in plan['jobs']}, {}, {'error': None}, threading.Event()

    class Page(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *a):
            pass

        def reply(self, body=b'', kind='text/plain', code=200):
            self.send_response(code)
            self.send_header('Content-Type', kind)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split('?')[0]
            picture = re.fullmatch(r'/(speaker|clip)/(\d+)\.png', path)
            font = re.fullmatch(r'/fonts/([\w-]+\.(?:otf|woff2))', path)
            photo = re.fullmatch(r'/photo/([\w-]+\.(?:jpe?g|png))', path)
            if path == '/':
                self.reply((HERE / 'layers.html').read_text(encoding='utf-8').replace('/*LOOK*/classic', '/*LOOK*/' + plan['look']).encode(), 'text/html; charset=utf-8')
            elif path == '/icons.json':
                self.reply((HERE / 'icons.json').read_bytes(), 'application/json')
            elif path == '/plan.json':
                self.reply(json.dumps(plan).encode(), 'application/json')
            elif picture and (outdir / picture[1] / (picture[2] + '.png')).exists():
                self.reply((outdir / picture[1] / (picture[2] + '.png')).read_bytes(), 'image/png')
            elif photo and (args.work / photo[1]).is_file():
                self.reply((args.work / photo[1]).read_bytes(), 'image/jpeg')
            elif font and (HERE / 'fonts' / font[1]).exists():
                self.reply((HERE / 'fonts' / font[1]).read_bytes(), 'font/otf')
            else:
                self.reply(b'not found', code=404)

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            url = urllib.parse.urlparse(self.path)
            name = urllib.parse.parse_qs(url.query).get('job', [''])[0]
            try:
                if url.path == '/frame':
                    if name not in running:
                        running[name] = subprocess.Popen([args.ffmpeg, '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{W}x{H}', '-r', RATE, '-i', '-'] + jobs[name]['encode'], stdin=subprocess.PIPE)
                    running[name].stdin.write(body)
                elif url.path == '/done':
                    running[name].stdin.close()
                    if running[name].wait():
                        raise RuntimeError('ffmpeg failed on ' + name)
                    print('made', name, flush=True)
                elif url.path == '/error':
                    state['error'] = body.decode(errors='replace')
                    finished.set()
                elif url.path == '/finish':
                    finished.set()
                self.reply()
            except Exception as e:
                state['error'] = str(e)
                self.reply(str(e).encode(), code=500)
                finished.set()

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Page)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    profile = tempfile.mkdtemp(prefix='captions-')
    browser = subprocess.Popen([args.chrome, '--headless=new', '--no-first-run', '--disable-extensions', '--user-data-dir=' + profile] + args.chrome_arg + [f'http://127.0.0.1:{server.server_port}/'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if not finished.wait(3600):
            state['error'] = 'took longer than an hour'
    finally:
        browser.terminate()
        browser.wait()
        server.shutdown()
        shutil.rmtree(profile, ignore_errors=True)
    if state['error']:
        sys.exit('Drawing failed: ' + state['error'])


def timeline(name, beats, frames, files, voice, voice_seconds, effects, original, cuts):
    """A Final Cut XML timeline: one track per layer, cut at every beat, so each piece can be moved or trimmed."""
    rate = '<rate><timebase>24</timebase><ntsc>TRUE</ntsc></rate>'
    url = lambda p: 'file://localhost/' + urllib.parse.quote(p.resolve().as_posix().lstrip('/'))
    seen, tracks, n = set(), [], 0
    ends = [b['frame'] for b in beats[1:]] + [frames]

    def file_tag(key, path, video):
        if key in seen:
            return f'<file id="{key}"/>'
        seen.add(key)
        media = f'<video><samplecharacteristics>{rate}<width>{W}</width><height>{H}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></video>' if video else '<audio><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics><channelcount>1</channelcount></audio>'
        return f'<file id="{key}"><name>{escape(path.name)}</name><pathurl>{escape(url(path))}</pathurl>{rate}<duration>{frames}</duration><media>{media}</media></file>'

    # the real shot runs untouched along the bottom, so removing what is above always brings it back
    edges = [0] + sorted(c for c in cuts if 0 < c < frames) + [frames]
    tracks.append('<track>' + ''.join(f'<clipitem id="o{a}"><name>original shot</name><enabled>TRUE</enabled><duration>{frames}</duration>{rate}<start>{a}</start><end>{b}</end><in>{a}</in><out>{b}</out>{file_tag("original", original, True)}</clipitem>' for a, b in zip(edges, edges[1:])) + '</track>')
    for key, path in files:
        items = ''
        for b, end in zip(beats, ends):
            if key not in b['layers']:
                continue
            n += 1
            items += f'<clipitem id="c{n}"><name>{escape(path.stem.split(' ', 1)[1] + " - " + b["name"])}</name><enabled>TRUE</enabled><duration>{frames}</duration>{rate}<start>{b["frame"]}</start><end>{end}</end><in>{b["frame"]}</in><out>{end}</out>{file_tag(key, path, True)}</clipitem>'
        tracks.append(f'<track>{items}</track>')
    length = min(frames, int(voice_seconds * FPS))
    audio = lambda n, name, path, a, b: f'<clipitem id="{name}{n}"><name>{name}</name><enabled>TRUE</enabled><duration>{length}</duration>{rate}<start>{a}</start><end>{b}</end><in>{a}</in><out>{b}</out>{file_tag(name + "file", path, False)}<sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack></clipitem>'
    sound = f'<track>{audio(1, "voice", voice, 0, length)}</track>'
    # the sound effects are cut a little before each screen, where its swoosh begins
    starts = [0] + [b['frame'] - 6 for b in beats[1:]]
    sound += '<track>' + ''.join(audio(n, 'sounds', effects, a, b) for n, (a, b) in enumerate(zip(starts, starts[1:] + [length])) if b > a) + '</track>'
    return f'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml><xmeml version="4"><sequence id="s1"><name>{escape(name)}</name><duration>{frames}</duration>{rate}<timecode>{rate}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode><media><video><format><samplecharacteristics>{rate}<width>{W}</width><height>{H}</height><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></format>{"".join(tracks)}</video><audio>{sound}</audio></media></sequence></xmeml>'


def patch(args, plan, name, out):
    """Draws only the split screens, as short files of their own that lie on top of a timeline already in Premiere."""
    beats, folder = plan['beats'], out / 'patch'
    folder.mkdir(exist_ok=True)
    clear = ['-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16']
    ends, tracks, plan['jobs'] = [b['frame'] for b in beats[1:]] + [plan['frames']], [], []
    rate = '<rate><timebase>24</timebase><ntsc>TRUE</ntsc></rate>'
    size = f'<width>{W}</width><height>{H}</height><pixelaspectratio>square</pixelaspectratio>'
    for key, title in (('clip', 'photo and shot'), ('text', 'captions'), ('fx', 'flashes')):
        items = ''
        for n, (b, end) in enumerate(zip(beats, ends), 1):
            if 'split' not in b:
                continue
            path, long = folder / f'screen {n} {title}.mov', end - b['frame']
            plan['jobs'].append({'name': f'{key}{n}', 'layer': key, 'at': list(range(b['frame'], end)), 'encode': clear + [str(path)]})
            url = 'file://localhost/' + urllib.parse.quote(path.resolve().as_posix().lstrip('/'))
            items += f'<clipitem id="{key}{n}"><name>{escape(title + " - " + b["name"])}</name><enabled>TRUE</enabled><duration>{long}</duration>{rate}<start>{b["frame"]}</start><end>{end}</end><in>0</in><out>{long}</out><file id="{key}{n}file"><name>{escape(path.name)}</name><pathurl>{escape(url)}</pathurl>{rate}<duration>{long}</duration><media><video><samplecharacteristics>{rate}{size}</samplecharacteristics></video></media></file></clipitem>'
        tracks.append(f'<track>{items}</track>')
    if not plan['jobs']:
        sys.exit('This plan has no split screen')
    serve(args, plan, out)
    (out / 'patch.xml').write_text(f'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml><xmeml version="4"><sequence id="p1"><name>{escape(name)}</name><duration>{plan["frames"]}</duration>{rate}<timecode>{rate}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode><media><video><format><samplecharacteristics>{rate}{size}<fielddominance>none</fielddominance></samplecharacteristics></format>{"".join(tracks)}</video><audio></audio></media></sequence></xmeml>', encoding='utf-8')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--work', type=Path, required=True)
    p.add_argument('--beats', type=Path, required=True)
    p.add_argument('--model', type=Path, required=True)
    p.add_argument('--ffmpeg', default='ffmpeg')
    p.add_argument('--chrome', required=True)
    p.add_argument('--chrome-arg', action='append', default=[])
    p.add_argument('--stills', action='store_true', help='only make one picture per beat, to check before the full run')
    p.add_argument('--sounds', type=Path, help='a folder of sound files to use instead of the made ones')
    p.add_argument('--sounds-only', action='store_true', help='only make the sounds of a finished video again')
    p.add_argument('--patch', action='store_true', help='draw only the split screens, to lie on top of a finished timeline')
    args = p.parse_args()

    import wave
    with wave.open(str(args.work / 'voice.wav')) as v:
        seconds = v.getnframes() / v.getframerate()
    design = planning.read(args.beats)
    frames = int(seconds * FPS)
    heard = find_words(json.loads((args.work / 'words.json').read_text(encoding='utf-8')))
    for b in design['beats']:
        b['layers'] += [k for k, wanted in (('back', b.get('ghost')), ('fx', b.get('fx') or b.get('move') or b.get('punch'))) if wanted and k not in b['layers']]
    beats, guessed = time_beats(design['beats'], heard, seconds)
    for b in beats:
        b['speaker'] = 'spk' in b['layers']
        print(f"{b['s']:6.2f}s {b['name']}: " + ', '.join(f'{w[0]} {w[1]:.2f}' for _, line in b['lines'] for w in line))
    if guessed:
        print('Times guessed for:', ', '.join(guessed))

    out = args.work / 'layers'
    out.mkdir(exist_ok=True)
    mix = ['-filter_complex', '[1:a][2:a]amix=2:duration=first:normalize=0,alimiter=limit=0.95[a]', '-map', '0:v', '-map', '[a]']
    sound = ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
    if args.sounds_only:
        sounds.make(beats, seconds, args.work / 'voice.wav', out / 'sounds.wav', args.sounds, args.ffmpeg)
        subprocess.run([args.ffmpeg, '-v', 'error', '-y', '-i', str(out / 'preview.mp4'), '-i', str(args.work / 'voice.wav'), '-i', str(out / 'sounds.wav')] + mix + ['-c:v', 'copy'] + sound + [str(out / 'preview-new.mp4')], check=True)
        (out / 'preview-new.mp4').replace(out / 'preview.mp4')
        print('Done:', out)
        return
    if args.patch:
        video_shots(args, beats, frames, out, 'split')
        plan = {'look': design.get('look', 'classic'), 'beats': beats, 'fps': FPS, 'frames': frames, 'speaker': False}
        if args.stills:
            spots = [f for b, e in zip(beats, [b['frame'] for b in beats[1:]] + [frames]) if 'split' in b for f in (b['frame'] + 6, (b['frame'] + e) // 2, e - 2)]
            plan['jobs'] = [{'name': 'stills', 'layer': 'all', 'at': spots, 'encode': ['-vf', f'scale=540:-1,tile={len(spots)}x1', '-frames:v', '1', str(out / 'patch.png')]}]
            serve(args, plan, out)
        else:
            patch(args, plan, design['name'], out)
        print('Done:', out)
        return
    cuts = {round(c * FPS) for c in design.get('cuts', [])}
    speaker = out / 'speaker'
    if (speaker / 'boxes.json').exists():
        boxes = json.loads((speaker / 'boxes.json').read_text())
    else:
        if speaker.exists():
            sys.exit(f'{speaker} is left over from a run that stopped; delete it and start again')
        boxes = cut_out(args, frames, cuts, speaker)

    video_shots(args, beats, frames, out)
    plan = {'look': design.get('look', 'classic'), 'beats': beats, 'fps': FPS, 'frames': frames, 'speaker': True, 'boxes': boxes}
    if args.stills:
        ends = [b['frame'] for b in beats[1:]] + [frames]
        plan['jobs'] = [{'name': 'stills', 'layer': 'all', 'at': [e - 2 for e in ends], 'encode': ['-vf', f'scale=360:-1,tile={len(ends)}x1', '-frames:v', '1', str(out / 'stills.png')]}]
        serve(args, plan, out)
        return
    sounds.make(beats, seconds, args.work / 'voice.wav', out / 'sounds.wav', args.sounds, args.ffmpeg)
    opaque = ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le']
    clear = ['-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16']
    colour = ['-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709']
    files = [(key, out / (title + '.mov')) for key, title in LAYERS if any(key in b['layers'] for b in beats)]
    plan['jobs'] = [{'name': key, 'layer': key, 'encode': colour + (opaque if key == 'bg' else clear) + [str(path)]} for key, path in files]
    plan['jobs'].append({'name': 'preview', 'layer': 'all', 'encode': ['-i', str(args.work / 'voice.wav'), '-i', str(out / 'sounds.wav')] + mix + colour + ['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p'] + sound + [str(out / 'preview.mp4')]})
    serve(args, plan, out)
    (out / 'timeline.xml').write_text(timeline(design['name'], beats, frames, files, args.work / 'voice.wav', seconds, out / 'sounds.wav', args.work / 'speaker_a.mp4', cuts), encoding='utf-8')
    print('Done:', out)


if __name__ == '__main__':
    main()
