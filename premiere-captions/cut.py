"""Cuts parts out of the camera files into the speaker_a.mp4 and voice.wav that make_layers.py starts from.

    python cut.py --out FOLDER --ffmpeg ffmpeg [--like voice.wav] "ORA_0001.MOV 12.5 16.0 x=1300" "ORA_0002.MOV 2 4.5 turn=left"

Each part is a file, its first and last second, and optionally: x= the middle of the upright picture in the camera's
pixels (the middle of the file when left out), y= and w= for a closer picture than the full height, turn=left or right for
a camera that was held on its side, and mute. The parts follow each other without a gap; the seconds where they join are
printed as the plan's "cuts:" line. With --like the voice gets the same loudness as that other file.
"""
import argparse
import re
import subprocess
import sys
from pathlib import Path

FPS = 24000 / 1001


def run(command):
    done = subprocess.run([str(c) for c in command], capture_output=True, text=True, encoding='utf-8', errors='replace')
    if done.returncode:
        sys.exit(done.stderr[-3000:])
    return done.stderr


def size(ffmpeg, file):
    text = subprocess.run([str(ffmpeg), '-hide_banner', '-i', str(file)], capture_output=True, text=True, encoding='utf-8', errors='replace').stderr
    found = re.search(r'Video:.*?\b(\d{3,5})x(\d{3,5})\b', text)
    if not found:
        sys.exit(f'{file} has no picture or is not there')
    return int(found[1]), int(found[2])


def loudness(ffmpeg, file):
    text = run([ffmpeg, '-hide_banner', '-i', file, '-map', '0:a:0', '-af', 'ebur128', '-f', 'null', '-'])
    return float(re.findall(r'I:\s+(-?[\d.]+) LUFS', text)[-1])


def part(ffmpeg, text, n):
    """One part as ffmpeg input, its two filters and its number of frames."""
    found = re.fullmatch(r'(.+?)\s+([\d.]+)\s+([\d.]+)((?:\s+\S+)*)', text.strip())
    if not found:
        sys.exit(f'Cannot read this part: {text}')
    file, start, end = Path(found[1]), float(found[2]), float(found[3])
    words = found[4].split()
    opts = dict(w.split('=', 1) for w in words if '=' in w)
    wide, high = size(ffmpeg, file)
    turn = {'left': 'transpose=2,', 'right': 'transpose=1,', None: ''}[opts.get('turn')]
    if turn:
        wide, high = high, wide
    w = int(opts.get('w', min(wide, high * 9 / 16)))
    h = round(w * 16 / 9)
    x = min(max(0, float(opts.get('x', wide / 2)) - w / 2), wide - w)
    y = min(max(0, float(opts.get('y', high / 2)) - h / 2), high - h)
    if x < 0 or y < 0:
        sys.exit(f'The picture is larger than the file: {text}')
    frames = round((end - start) * FPS)
    seconds = frames / FPS
    video = f'[{n}:v:0]fps=24000/1001,{turn}crop={w // 2 * 2}:{h // 2 * 2}:{round(x)}:{round(y)},scale=1080:1920:flags=lanczos,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1,trim=end_frame={frames},setpts=PTS-STARTPTS[v{n}]'
    fade = f'afade=t=in:d=0.01,afade=t=out:st={seconds - .01:.4f}:d=0.01'
    sound = f'[{n}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=end={seconds:.6f},asetpts=PTS-STARTPTS,{"volume=0," if "mute" in words else ""}{fade}[a{n}]'
    return ['-ss', start, '-t', seconds + .5, '-i', file], video, sound, frames


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--ffmpeg', default='ffmpeg')
    p.add_argument('--like', type=Path, help='a voice.wav whose loudness to match')
    p.add_argument('parts', nargs='+')
    args = p.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    parts = [part(args.ffmpeg, text, n) for n, text in enumerate(args.parts)]
    every = ''.join(f'[v{n}][a{n}]' for n in range(len(parts)))
    graph = ';'.join(f for _, video, sound, _ in parts for f in (video, sound)) + f';{every}concat=n={len(parts)}:v=1:a=1[v][a]'
    raw, voice = args.out / 'voice raw.wav', args.out / 'voice.wav'
    run([args.ffmpeg, '-y', *(c for inputs, *_ in parts for c in inputs), '-filter_complex', graph,
         '-map', '[v]', '-r', '24000/1001', '-c:v', 'libx264', '-crf', '12', '-preset', 'medium', args.out / 'speaker_a.mp4',
         '-map', '[a]', '-c:a', 'pcm_s16le', raw])
    gain = min(24, loudness(args.ffmpeg, args.like) - loudness(args.ffmpeg, raw)) if args.like else 0
    run([args.ffmpeg, '-y', '-i', raw, '-af', f'volume={gain:.2f}dB,alimiter=limit=0.9:level=false', '-c:a', 'pcm_s16le', voice])
    raw.unlink()
    at, cuts = 0, []
    for *_, frames in parts:
        at += frames
        cuts.append(at)
    print(f'{at} frames, {at / FPS:.3f} s, gain {gain:.1f} dB')
    print('cuts:', *(f'{c / FPS:.3f}' for c in cuts[:-1]))
    print('Done:', args.out)


if __name__ == '__main__':
    main()
