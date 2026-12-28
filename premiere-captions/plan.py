"""Reads a video's plan: either the full beats.json, or a short text file with one screen per line.

    name: Rolex
    look: page
    cuts: 3.3 13.6
    real | but *it's +legal
    icons watch shield stamp=YES | the answer / *yes
    clip shot.mp4@1.5 | words over the clip

Words marked * are heavy and + heavy in the accent colour; / starts a new line. Scenes: real, behind big=WORD
(a huge word behind the speaker in the real shot), icons A [B C], speaker [A B], big=WORD [speaker], page A [big= label=],
clip FILE[@seconds], pic NAME (one of the drawn pictures), split PHOTO [seam=1000 up=150] (the real shot moves up by "up"
and the photo pops into the part below "seam"). Extra words: red, paper, black, stamp=, move=, fx=, ghost=, start=,
punch=SECONDS (the screen is punched and cracks then, with a boom; add glove for a boxing glove flying in).
An underscore in a value is a space. Colours, moves and wipes that are left out are chosen in turn.
"""
import json

MOVES = ['left', 'zoom', 'up', 'spin', 'right', 'twist', 'down']
WIPES = ['slats', 'flash', 'bars', 'ring']


def read(path):
    text = path.read_text(encoding='utf-8')
    if path.suffix == '.json':
        return json.loads(text)
    head, beats = {'cuts': []}, []
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        if '|' not in line:
            key, _, value = line.partition(':')
            head[key.strip()] = [float(v) for v in value.split()] if key.strip() == 'cuts' else value.strip()
            continue
        try:
            beats.append(screen(line, len(beats), beats[-1] if beats else None, head.get('look')))
        except Exception as e:
            raise SystemExit(f'{path.name} line {number}: {e!r} in: {line}')
    return {**head, 'beats': beats}


def screen(line, n, before, look):
    scene, words = (p.strip() for p in line.split('|', 1))
    kind, *rest = scene.split()
    opts = dict(p.split('=', 1) for p in [kind] * ('=' in kind) + rest if '=' in p)
    opts = {k: v.replace('_', ' ') for k, v in opts.items()}
    plain = [p for p in rest if '=' not in p]
    colour = next((p for p in plain if p in ('red', 'paper', 'black')), None)
    names = [p for p in plain if p not in ('red', 'paper', 'black', 'speaker', 'glove')]
    if '=' in kind:
        kind = 'big'
    real = kind in ('real', 'behind', 'split')
    b = {'keys': [], 'lines': [], 'odd': n % 2}
    if colour is None:
        turn = ['red', 'paper', 'black']
        last = before['bg'] if before else 'real'
        colour = turn[n % 3] if turn[n % 3] != last else turn[(n + 1) % 3]
    b['bg'] = 'real' if real else 'paper' if kind == 'page' else 'black' if kind == 'clip' else colour
    layers = {'real': [], 'behind': ['back', 'spk'], 'icons': ['front'], 'speaker': ['back', 'spk', 'front'], 'big': ['back', 'spk', 'front'] if 'speaker' in plain else ['back'], 'page': ['back', 'front'], 'clip': ['clip'], 'split': ['clip'], 'pic': ['back', 'spk', 'front']}[kind]
    b['layers'] = ([] if real else ['bg']) + layers + ['text']
    if kind == 'clip':
        file, _, start = names[0].partition('@')
        b['clip'] = {'file': file, 'from': float(start or 0)}
    elif kind == 'split':
        b['split'] = {'photo': names[0], 'seam': int(opts.get('seam', 1000)), 'up': int(opts.get('up', 150))}
    elif kind == 'pic':
        b['pic'] = names[0]
    elif kind != 'real':
        b['pic'] = {'speaker': 'iconspk'}.get(kind, kind)
        b['icons'] = names
    if kind in ('behind', 'big') and not opts.get('big'):
        raise ValueError('needs big=WORD')
    for k in ('big', 'label', 'stamp', 'ghost', 'tone'):
        if k in opts:
            b[k] = opts[k]
    if 'punch' in opts:
        b['punch'] = float(opts['punch'])
        if 'glove' in plain:
            b['icons'] = ['boxing-glove']
    if 'start' in opts:
        b['start'] = float(opts['start'])

    count, low = 0, real or kind == 'clip'
    for part in words.split('/'):
        row, heavy = [], False
        for w in part.split():
            strong = w[0] in '*+'
            word = w[1:] if strong else w
            row.append([word, 1, 'accent'] if w[0] == '+' else [word, 1] if strong else [word])
            if strong:
                heavy = True
                b['keys'].append(count)
            count += 1
        letters = len(part.replace('*', '').replace('+', '').strip())
        size = (78 if low else 94) if not heavy else max(110, min(118 if kind == 'split' else 150 if real else 230, int(1750 / max(4, letters))))
        b['lines'].append([size, row])
    rows = sum(size for size, _ in b['lines'])
    b['y'] = 1730 - rows if kind == 'split' else 1230 if real else 1500 - rows if kind == 'clip' else 230 if rows < 420 else 190
    b['name'] = ' '.join(w[0] for _, row in b['lines'] for w in row)[:28]

    if not real:
        b['move'] = opts.get('move', MOVES[n % len(MOVES)])
    if opts.get('fx') != 'none':
        wipe = opts.get('fx') or ('tint' if look == 'page' and n % 3 == 0 else WIPES[n % len(WIPES)])
        if n and ('fx' in opts or not real or before['bg'] != 'real'):
            b['fx'] = wipe
    return b
