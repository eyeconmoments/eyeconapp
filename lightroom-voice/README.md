# Voice Control for Lightroom Classic (Windows)

Set phrases only, using the speech recognition built into Windows: free, offline, nothing leaves the PC.

**Install:** run `Install Lightroom Voice.cmd` and restart Lightroom Classic. The cloud version of Lightroom can't load plugins.

**Use:** File > Plug-in Extras > Start or stop voice control. "What can I say?" in the same menu lists the phrases.
Say "exposure", then "plus, plus"; the slider stays chosen on the next picture. In the Library, "next, next" and "five".
"Same again" and "batch edit" copy the look of the last picture you were on, but not its crop, straightening, masks or
spot removal, which belong to that picture.

**How it works:** `listen.ps1` (shared with `premiere-voice`) writes what it hears to a temp file; `Session.lua` reads it
and `Voice.lua` does the edit. Phrases are in `phrases.txt`.

**Tests:** `lua5.1 lightroom-voice/tests/voice_test.lua` from the repo root, and `premiere-voice/tests/recognition.ps1` on Windows.
