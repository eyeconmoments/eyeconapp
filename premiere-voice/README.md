# Voice Editor for Premiere Pro (Windows)

A docked panel that edits when you speak. A floating button starts and stops listening, and speech counts only while
Premiere is in front.

**Listening:** with a Gemini key, Google hears each phrase you say while Premiere is in front and picks from the command list.
Without a key or internet the PC does it itself, less well, with Windows and [whisper.cpp](https://github.com/ggml-org/whisper.cpp), which the
installer downloads (about 70 MB, or 1 GB on a PC with a good NVIDIA card). What the speakers play is taken out of the microphone.
On Google's free plan, what is sent may be used to improve its products.

Requests in your own words ("move this up so I can put something at the bottom", or anything after "Premiere") are sent
to Gemini along with nearby clip names, the frame on screen and the last few things said, and come back as a list of steps from
`panel/js/planner.js`, or as a question asked out loud. Anything not on that list is refused. Set phrases still work while it thinks.

**Install:** double-click `Install Voice Editor.cmd`, restart Premiere, then open Window > Extensions > Voice Editor.

**Use:** click Start listening, click the timeline once, then speak. The panel lists every phrase.

- "Split here, move up" cuts the talking head (and its sound) where the playhead was when you started speaking,
  and moves everything after the cut up by the "Move up by" amount. "Split here, move back" ends that section.
- "Save these effects as TikTok style edit 1" keeps the picture effects, settings and keyframes of the selected clips, with any
  separate sound file selected under them, and
  "paste TikTok style edit 1" puts them on others, in any project. Looks are in `%APPDATA%\EyeconVoiceEditor\looks.json`. A look from
  several clips goes on in the same order, starting again when it runs out. Premiere's scripting can't copy masks, text, transitions or some plug-in settings; the panel says what is missing where it can tell. Glides that
  ease are pasted with a keyframe every other frame.
- "Undo that" takes back a whole voice edit at once.
- Phrases marked `keys` in `panel/js/commands.js` press Premiere's default shortcuts, so they need the timeline
  clicked first and won't match a customised keyboard layout.
- **TikTok videos:** choose TikTok at the top of the panel, then Whole video or In to Out.
  - *Cut pauses and switch cameras* does both in one go, in the best order, with one undo: it finds the sentences while the pauses can still be heard, cuts the pauses, then lets the cameras take turns. The next two do only one of them.
  - *Only cut the pauses* takes the silences out of the talking on every camera and its sound together. Grade 1 cuts right up to the words, 2 leaves a short breath (about a fifth of a second), 3 a longer one (about a third). Holes of under five seconds that earlier cuts left are closed too. Bigger ones are the space between two videos: those, the other videos and the music stay where they are.
  - *Only switch cameras* needs the second camera on the track above the first. Google hears the phrases and says which begin a sentence; without it, the longer pauses decide. The cameras also change at every cut where something was taken out, so the same camera is never on both sides of one. The upper clips are only switched off, not removed, so it can be pressed again; videos where an older version removed them need a copy from before that; cutting pauses afterwards lines the cameras up again.
  - Under each button it says whether that was done to the video the playhead is on, and how long ago. It goes by the footage, so it still knows after videos are moved. Cuts made before this was added, or by hand, show as "Looks done".
  - *Check against the script* compares what is said with the script pasted in the panel. Parts in the wrong place move into script order. A missing line is looked for in the unused parts of the footage in the video (this needs ffmpeg on the PC) and put in, on every camera, with another label colour. Markers show the rest: red missing, green put back, cyan moved, yellow said twice, orange said differently. Premiere can't change the label colour of a clip that is already on the timeline, so moved parts only get a marker. It needs a Gemini key. With several videos in the part, of any length, nothing is moved: paste one script or many one after another (a heading like "Video 2" or two empty rows between them helps it tell them apart), and it marks and lists what is missing, where it is in the footage, what is in the wrong place, said twice or said differently. The quick Gemini model writes down the sound, about one request for every four minutes of talking, and the better one compares the words. Both are on Google's free tier; when a daily limit runs out the panel says so.
  - After every press it checks that no pictures went missing on any track. If some did, it puts everything back, or opens the safety copy if Premiere can't undo that far.
  - Each press keeps a copy of the sequence in your project, called "... (before cuts)", and *Undo the last one* puts it back.
- If your video's own sound sets off commands, use headphones or tick "Only act when I say Premiere first".

**Tests:** `node --test premiere-voice/tests/*.test.js`, plus `tests/recognition.ps1` on Windows, which speaks every phrase
with a computer voice and checks that it is recognised.
