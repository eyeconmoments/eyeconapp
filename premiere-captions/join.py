"""Puts several finished videos one after another on a single Premiere timeline.

    python join.py --name "All videos" --gap 5 --out all.xml FOLDER [FOLDER ...]

Each FOLDER is a video's work folder, holding layers/timeline.xml from make_layers.py. The videos follow in the order
given, with --gap seconds between them and a marker with the name at each start. Every layer keeps its own track.
"""
import argparse
import sys
import urllib.parse
import xml.etree.ElementTree as ET
from pathlib import Path

ORDER = ['speaker_a.mp4', '1 background.mov', '1b video shot.mov', '2 shapes behind.mov', '3 speaker.mov', '4 pictures.mov', '5 captions.mov', '6 flashes and wipes.mov', 'voice.wav', 'sounds.wav']


def join(name, folders, gap, patches=False):
    """The joined timeline as an XML tree, and a line about each video."""
    joined, tracks, report, start = None, {}, [], 0
    for n, folder in enumerate(folders, 1):
        path = folder / 'layers' / 'timeline.xml'
        if not path.exists():
            sys.exit(f'{path} is missing; that video is not finished')
        tree = ET.parse(path)
        sequence = tree.getroot().find('sequence')
        frames = int(sequence.find('duration').text)
        if patches:
            path = folder / 'layers' / 'patch.xml'
            if not path.exists():
                start += frames + gap
                continue
            tree = ET.parse(path)
            sequence = tree.getroot().find('sequence')
        for url in sequence.iter('pathurl'):
            local = urllib.parse.unquote(urllib.parse.urlparse(url.text).path)
            if not (Path(local.lstrip('/')).exists() or Path(local).exists()):
                sys.exit(f'{path} uses {local}, which is not there')
        if joined is None:
            joined = tree
        for row, track in enumerate(sequence.findall('media/*/track')):
            items = track.findall('clipitem')
            if not items:
                continue
            kind = row if patches else items[0].find('file/name').text
            if not patches and kind not in ORDER:
                sys.exit(f'{path} has a layer this does not know: {kind}')
            for item in items:
                item.set('id', f'v{n}-{item.get("id")}')
                file = item.find('file')
                file.set('id', f'v{n}-{file.get("id")}')
                for edge in ('start', 'end'):
                    item.find(edge).text = str(int(item.find(edge).text) + start)
                tracks.setdefault(kind, ET.Element('track')).append(item)
        title = sequence.find('name').text
        report.append((start, frames, title))
        start += frames + gap
    sequence = joined.getroot().find('sequence')
    sequence.find('name').text = name
    sequence.find('duration').text = str(start - gap)
    for media in ('video', 'audio'):
        parent = sequence.find('media/' + media)
        for track in parent.findall('track'):
            parent.remove(track)
        for kind in sorted(tracks) if patches else ORDER:
            if kind in tracks and (not patches and kind.endswith('.wav')) == (media == 'audio'):
                parent.append(tracks[kind])
    for at, _, title in report:
        marker = ET.SubElement(sequence, 'marker')
        for key, value in (('name', title), ('comment', ''), ('in', at), ('out', -1)):
            ET.SubElement(marker, key).text = str(value)
    return joined, report


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--name', required=True)
    p.add_argument('--gap', type=float, default=5, help='seconds between two videos')
    p.add_argument('--patches', action='store_true', help='join the split screens drawn with --patch, at the places they have on the joined timeline')
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('folders', type=Path, nargs='+')
    args = p.parse_args()
    tree, report = join(args.name, args.folders, round(args.gap * 24), args.patches)
    args.out.write_text('<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml>' + ET.tostring(tree.getroot(), encoding='unicode'), encoding='utf-8')
    for at, frames, title in report:
        print(f'{at / 24 // 60:.0f}:{at / 24 % 60:05.2f}  {frames} frames  {title}')
    print('Done:', args.out)


if __name__ == '__main__':
    main()
