# Voice Control for Lightroom Classic (Windows)

**Listening:** with a Gemini key, Google hears each phrase you say while Lightroom is in front and picks from the command list.
Without a key or internet the PC does it itself, less well, with Windows and [whisper.cpp](https://github.com/ggml-org/whisper.cpp), which the
installer downloads (about 70 MB, or 1 GB on a PC with a good NVIDIA card). What the speakers play is taken out of the microphone.
On Google's free plan, what is sent may be used to improve its products.

**Install:** run `Install Lightroom Voice.cmd` and restart Lightroom Classic. The cloud version of Lightroom can't load plugins.

**Use:** click the floating "Start listening" button, which appears when Lightroom opens; drag it anywhere. Speech counts
only while Lightroom is in front. File > Plug-in Extras has "What can I say?" and "Show or hide voice control".
Say "exposure", then "plus, plus"; the slider stays chosen on the next picture. In the Library, "next, next" and "five".
"Same again" and "batch edit" copy the look of the last picture you were on, but not its crop, straightening, masks or
spot removal, which belong to that picture.

**How it works:** `listen.ps1` (shared with `premiere-voice`) writes what it hears to a temp file; `Session.lua` reads it
and `Voice.lua` does the edit. Phrases are in `phrases.txt`.

**Tests:** `lua5.1 lightroom-voice/tests/voice_test.lua` from the repo root, and `premiere-voice/tests/recognition.ps1` on Windows.

**The AI editor** needs a Gemini key (File > Plug-in Extras > Gemini key, shared with the Premiere panel). Anything that isn't a
set phrase goes to Gemini with a 768 pixel copy of the picture in front, its settings and the last few things said and done
(`Editor.cs`). It answers with steps that `Editor.lua` carries out, or asks a question out loud. It can change the sliders listed
in `Editor.lua`, select, rate, flag, cull and use every set phrase; it can't crop to a shape, mask, remove objects, export or
delete. "Edit these" sends each selected picture in turn. "Cull these pictures" sends copies too; it only sets pick and reject
flags and skips pictures already flagged. Requests run in the background, so set phrases still work at once.
