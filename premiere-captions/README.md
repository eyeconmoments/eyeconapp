# Animated captions for Premiere

Makes a reel-style edit from one talking clip: captions word by word, the speaker cut out in black and white, and pictures that pop in on the words.

`make_layers.py` takes a folder with `speaker_a.mp4` (upright 1080x1920), `voice.wav` and whisper's `words.json`, plus a `beats.json` that says which words go on which screen. It writes to `layers/`:

- a ProRes file per layer (background, video shot, shapes, speaker, pictures, captions, flashes), see-through apart from the background
- `sounds.wav`: swooshes, flickers and buzzes for the cuts, made by `sounds.py`, or cut from your own files with `--sounds FOLDER` (picked by file name: whoosh, glitch, hit, impact, click, riser, ticking, typing); `--sounds-only` renews the sound of a finished video without drawing it again
- `timeline.xml`, which Premiere imports as a new sequence with each layer on its own track, cut at every screen
- `preview.mp4`

Use `--stills` first: it makes one picture per screen to check.

The plan can also be a short text file, which is quicker to write (read by `plan.py`, which picks the moves, wipes and colours in turn):

```
name: Animated captions - example
look: page
cuts: 13.6
behind big=ROLEX | Can they *really / *do +that?
icons page-facing-up stamp=ALLOWED | They need a / *good +reason.
clip arrest.mp4@2.5 | That's when it / *changed.
real | And that was it.
```

Each line is one screen: what is on it, then the words as spoken. `*word` is heavy, `+word` heavy in the accent colour, `/` starts a new caption line and `_` stands for a space in an option. The screens are `real`, `behind` (a huge word behind the speaker in the real shot), `speaker`, `icons`, `page` (a black-and-white photo card), `big`, `clip` (footage), `split PHOTO` (the real shot moves up and a photo from the work folder pops into the bottom half; `seam=` is where they meet, `up=` how far the shot moves) and `pic` (a drawing from `PIC`). `look` is one of classic, page, casefile, editorial, neon or poster (`LOOKS` in `layers.html`), and icon names are the keys of `icons.json` (Microsoft Fluent Emoji, MIT licence).

`layers.html` holds all the drawing. A picture in `beats.json` (`"pic"`) is one of the names in its `PIC` list. `"move"` is how a screen flies in (left, right, up, down, spin, twist, zoom), `"fx"` what covers the cut (flash, slats, bars, ring) and `"ghost"` the big text sliding behind. `"bg": "real"` leaves the real shot showing with calm captions over it; the untouched shot always runs along the bottom track of the timeline. The font licences are in `fonts/`.

`cut.py` makes the first two of those files out of the camera's own files: any number of parts, cropped upright around the speaker, with the seconds where they join.

`join.py` puts several finished videos one after another on a single timeline, with a gap and a marker between them and every layer on its own track. `A+B` joins an opening and its video without a gap, `FOLDER@SECONDS` leaves out the start of a video, and `--card` puts a short end card after every video.

To add split screens to a video that is already in Premiere, change those lines in its plan and run `make_layers.py` with `--patch`: only they are drawn, as short files of their own, and need no cut-out speaker. `join.py` then lays them on top of their video.

Needs Python with numpy and onnxruntime, ffmpeg, Chrome, and `rvm_resnet50_fp32.onnx` from the RobustVideoMatting 1.0.0 release.
