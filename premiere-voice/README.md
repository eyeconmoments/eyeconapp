# Voice Editor for Premiere Pro (Windows)

A docked panel that edits when you speak. Set phrases are recognised on the PC by Windows and by
[whisper.cpp](https://github.com/ggml-org/whisper.cpp), which the installer downloads (about 70 MB, or 1 GB on a PC with a good NVIDIA card, where a far more accurate model runs), so they are free, work
offline and never leave it. A floating button starts and stops listening, and speech counts only while Premiere is in front.
What the speakers play is taken out of the microphone. Requests in your own words ("move this up so I can put something at the bottom", or anything after "Premiere")
are sent to Gemini with your own key, along with nearby clip names, and come back as a list of steps from
`panel/js/planner.js`. Anything not on that list is refused.

**Install:** double-click `Install Voice Editor.cmd`, restart Premiere, then open Window > Extensions > Voice Editor.

**Use:** click Start listening, click the timeline once, then speak. The panel lists every phrase.

- "Split here, move up" cuts the talking head (and its sound) where the playhead was when you started speaking,
  and moves everything after the cut up by the "Move up by" amount. "Split here, move back" ends that section.
- "Undo that" takes back a whole voice edit at once.
- Phrases marked `keys` in `panel/js/commands.js` press Premiere's default shortcuts, so they need the timeline
  clicked first and won't match a customised keyboard layout.
- If your video's own sound sets off commands, use headphones or tick "Only act when I say Premiere first".

**Tests:** `node --test premiere-voice/tests/*.test.js`, plus `tests/recognition.ps1` on Windows, which speaks every phrase
with a computer voice and checks that it is recognised.
