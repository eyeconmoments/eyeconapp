"""Puts several finished videos one after another on a single Premiere timeline.

    python join.py --name "All videos" --gap 5 --card end-card.mp4 --out all.xml FOLDER [FOLDER ...]

Each FOLDER is a video's work folder, holding layers/timeline.xml from make_layers.py. The videos follow in the order
given, with --gap seconds between them and a marker with the name at each start. Every layer keeps its own track.
FOLDER+FOLDER joins parts of one video without a gap (an opening, the video, an ending); the longest part gives the name.
FOLDER@SECONDS leaves out what comes before that second, for an opening that already says it.
Split screens drawn with --patch lie on top of their video, and --card goes after every video, each on tracks of their own.
"""
import argparse
import copy
import re
import sys
import urllib.parse
import xml.etree.ElementTree as ET
from pathlib import Path

ORDER = ['speaker_a.mp4', '1 background.mov', '1b video shot.mov', '2 shapes behind.mov', '3 speaker.mov', '4 pictures.mov', '5 captions.mov', '6 flashes and wipes.mov', 'photo and shot.mov', 'captions.mov', 'flashes.mov', 'card', 'voice.wav', 'sounds.wav']


def read(path):
    """The sequence in a timeline file whose footage is all there."""
    if not path.exists():
        sys.exit(f'{path} is missing; that video is not finished')
    tree = ET.parse(path)
    for url in tree.iter('pathurl'):
        local = urllib.parse.unquote(urllib.parse.urlparse(url.text).path)
        if not (Path(local.lstrip('/')).exists() or Path(local).exists()):
            sys.exit(f'{path} uses {local}, which is not there')
    return tree


def join(name, videos, gap, card=None, card_frames=60):
    """The joined timeline as an XML tree, and a line about each video. A video is a list of (folder, first frame) pairs."""
    joined, tracks, report, start, n = None, {}, [], 0, 0
    for folders in videos:
        first, titles = start, []
        for folder, skip in folders:
            tree = read(folder / 'layers' / 'timeline.xml')
            if joined is None:
                joined = tree
            sequence = tree.getroot().find('sequence')
            frames = int(sequence.find('duration').text) - skip
            if frames <= 0:
                sys.exit(f'{folder} is shorter than the part to leave out')
            titles.append((frames, sequence.find('name').text))
            sequences = [sequence]
            if (folder / 'layers' / 'patch.xml').exists():
                sequences.append(read(folder / 'layers' / 'patch.xml').getroot().find('sequence'))
            for sequence in sequences:
                n += 1
                for track in sequence.findall('media/*/track'):
                    items = track.findall('clipitem')
                    if not items:
                        continue
                    kind = re.sub(r'^screen \d+ ', '', items[0].find('file/name').text)
                    if kind not in ORDER:
                        sys.exit(f'{folder} has a layer this does not know: {kind}')
                    described = {}
                    for item in items:
                        if len(item.find('file')):
                            described[item.find('file').get('id')] = item.find('file')
                        if int(item.find('end').text) <= skip:
                            continue
                        late = max(0, skip - int(item.find('start').text))
                        item.find('start').text = str(int(item.find('start').text) + late)
                        item.find('in').text = str(int(item.find('in').text) + late)
                        item.set('id', f'v{n}-{item.get("id")}')
                        file = item.find('file')
                        if not len(file) and file.get('id') in described:
                            item[list(item).index(file)] = file = described[file.get('id')]
                        described.pop(file.get('id'), None)
                        file.set('id', f'v{n}-{file.get("id")}')
                        for edge in ('start', 'end'):
                            item.find(edge).text = str(int(item.find(edge).text) - skip + start)
                        tracks.setdefault(kind, ET.Element('track')).append(item)
            start += frames
        if card:
            item = ET.fromstring(f'<clipitem id="card{first}"><name>end card</name><enabled>TRUE</enabled><duration>{card_frames}</duration><rate><timebase>24</timebase><ntsc>TRUE</ntsc></rate><start>{start}</start><end>{start + card_frames}</end><in>0</in><out>{card_frames}</out><file id="cardfile"/></clipitem>')
            if 'card' not in tracks:
                size = copy.deepcopy(joined.getroot().find('sequence/media/video/format/samplecharacteristics'))
                file = item.find('file')
                ET.SubElement(file, 'name').text = card.name
                ET.SubElement(file, 'pathurl').text = 'file://localhost/' + urllib.parse.quote(card.resolve().as_posix().lstrip('/'))
                file.append(copy.deepcopy(item.find('rate')))
                ET.SubElement(file, 'duration').text = str(card_frames)
                ET.SubElement(ET.SubElement(file, 'media'), 'video').append(size)
            tracks.setdefault('card', ET.Element('track')).append(item)
            start += card_frames
        report.append((first, start - first, max(titles)[1]))
        start += gap
    sequence = joined.getroot().find('sequence')
    sequence.find('name').text = name
    sequence.find('duration').text = str(start - gap)
    for media in ('video', 'audio'):
        parent = sequence.find('media/' + media)
        for track in parent.findall('track'):
            parent.remove(track)
        for kind in ORDER:
            if kind in tracks and kind.endswith('.wav') == (media == 'audio'):
                parent.append(tracks[kind])
    for at, _, title in report:
        marker = ET.SubElement(sequence, 'marker')
        for key, value in (('name', title), ('comment', ''), ('in', at), ('out', -1)):
            ET.SubElement(marker, key).text = str(value)
    return joined, report


def part(text):
    """FOLDER or FOLDER@SECONDS as a folder and its first frame."""
    found = re.fullmatch(r'(.+)@([\d.]+)', text)
    return (Path(found[1]), round(float(found[2]) * 24000 / 1001)) if found else (Path(text), 0)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--name', required=True)
    p.add_argument('--gap', type=float, default=5, help='seconds between two videos')
    p.add_argument('--card', type=Path, help='a short 1080x1920 clip to put after every video')
    p.add_argument('--card-frames', type=int, default=60, help='how many frames of it')
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('folders', nargs='+', help='FOLDER, FOLDER@SECONDS or FOLDER+FOLDER')
    args = p.parse_args()
    if args.card and not args.card.exists():
        sys.exit(f'{args.card} is not there')
    tree, report = join(args.name, [[part(f) for f in v.split('+')] for v in args.folders], round(args.gap * 24), args.card, args.card_frames)
    args.out.write_text('<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml>' + ET.tostring(tree.getroot(), encoding='unicode'), encoding='utf-8')
    for at, frames, title in report:
        print(f'{at / 24 // 60:.0f}:{at / 24 % 60:05.2f}  {frames} frames  {title}')
    print('Done:', args.out)


if __name__ == '__main__':
    main()
