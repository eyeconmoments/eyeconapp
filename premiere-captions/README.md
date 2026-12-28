# Animated captions for Premiere

Makes a reel-style edit from one talking clip: captions word by word, the speaker cut out in black and white, and pictures that pop in on the words.

`make_layers.py` takes a folder with `speaker_a.mp4` (upright 1080x1920), `voice.wav` and whisper's `words.json`, plus a `beats.json` that says which words go on which screen. It writes to `layers/`:

- a ProRes file per layer (background, video shot, shapes, speaker, pictures, captions, flashes), see-through apart from the background
- `sounds.wav`: swooshes, flickers and buzzes for the cuts, made by `sounds.py`
- `timeline.xml`, which Premiere imports as a new sequence with each layer on its own track, cut at every screen
- `preview.mp4`

Use `--stills` first: it makes one picture per screen to check.

`layers.html` holds all the drawing. A picture in `beats.json` (`"pic"`) is one of the names in its `PIC` list. `"move"` is how a screen flies in (left, right, up, down, spin, twist, zoom), `"fx"` what covers the cut (flash, slats, bars, ring) and `"ghost"` the big text sliding behind. `"bg": "real"` leaves the real shot showing with calm captions over it; the untouched shot always runs along the bottom track of the timeline. The font is Inter (licence in `fonts/`).

Needs Python with numpy and onnxruntime, ffmpeg, Chrome, and `rvm_resnet50_fp32.onnx` from the RobustVideoMatting 1.0.0 release.
