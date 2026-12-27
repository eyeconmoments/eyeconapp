# Animated captions for Premiere

Makes a reel-style edit from one talking clip: captions word by word, the speaker cut out in black and white, and pictures that pop in on the words.

`make_layers.py` takes a folder with `speaker_a.mp4` (upright 1080x1920), `voice.wav` and whisper's `words.json`, plus a `beats.json` that says which words go on which screen. It writes to `layers/`:

- five ProRes files, one per layer (background, shapes, speaker, pictures, captions), see-through apart from the background
- `timeline.xml`, which Premiere imports as a new sequence with each layer on its own track, cut at every screen
- `preview.mp4`

Use `--stills` first: it makes one picture per screen to check.

`layers.html` holds all the drawing. A picture in `beats.json` (`"pic"`) is one of the names in its `PIC` list. The font is Inter (licence in `fonts/`).

Needs Python with numpy and onnxruntime, ffmpeg, Chrome, and `rvm_resnet50_fp32.onnx` from the RobustVideoMatting 1.0.0 release.
