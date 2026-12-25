# Voice Control for Lightroom Classic (Windows)

Set phrases are recognised on the PC by Windows and by [whisper.cpp](https://github.com/ggml-org/whisper.cpp), which the
installer downloads (about 70 MB, or 1 GB on a PC with a good NVIDIA card, where a far more accurate model runs).
What the speakers play is taken out of the microphone. Free, offline, nothing leaves the PC.

**Install:** run `Install Lightroom Voice.cmd` and restart Lightroom Classic. The cloud version of Lightroom can't load plugins.

**Use:** click the floating "Start listening" button, which appears when Lightroom opens; drag it anywhere. Speech counts
only while Lightroom is in front. File > Plug-in Extras has "What can I say?" and "Show or hide voice control".
Say "exposure", then "plus, plus"; the slider stays chosen on the next picture. In the Library, "next, next" and "five".
"Same again" and "batch edit" copy the look of the last picture you were on, but not its crop, straightening, masks or
spot removal, which belong to that picture.

**How it works:** `listen.ps1` (shared with `premiere-voice`) writes what it hears to a temp file; `Session.lua` reads it
and `Voice.lua` does the edit. Phrases are in `phrases.txt`.

**Tests:** `lua5.1 lightroom-voice/tests/voice_test.lua` from the repo root, and `premiere-voice/tests/recognition.ps1` on Windows.

**With a Gemini key** (File > Plug-in Extras > Gemini key, shared with the Premiere panel): requests in your own words
("make these a bit warmer") send the words to Google, and "cull these pictures" sends 768 pixel copies of the pictures.
Culling only sets pick and reject flags, skips pictures already flagged, and never deletes.
