# Premiere Autostage

A Windows tool that runs next to Adobe Premiere Pro 2023 (v23) or newer and, on your wedding edits:

1. duplicates the latest "… Stage N" sequence as "… Stage N+1" (the old stage stays untouched as a backup),
2. clicks Lumetri Color **Auto** on every clip of the new stage,
3. applies Warp Stabilizer (Method: Position) to nested sequences, one at a time,
4. saves as it goes.

> **Status: Stage 2 test build.** Start makes the new stage and runs Lumetri Auto on its clips.
> Warp is not built yet. Diagnostics (bottom row) change nothing.

| Stage | What it adds | Status |
|-------|--------------|--------|
| 0 | Bridge panel, diagnostics (monitors/scaling, Premiere, ExtendScript, clip survey, Auto button found on screen, Warp status test) | tested |
| 1 | Make the new stage (pick sequence, duplicate, rename, same bin, open it, save) | tested |
| 2 | Lumetri Auto on every clip, with read-back check and retries | tested |
| 3 | Warp Stabilizer on nests, one at a time; finished = Warp's AnalysisStatusCounter reaches 408 (104 analysing, 305 stabilising) with no Analyzing text and CPU settled | tested on 5 nests |
| 4 | Render In to Out at the end: In at the start, Out at the end of the whole sequence (set by script and read back), then Sequence > Render In to Out from the menu; waits for Premiere's rendering window to close, then saves. Tick box, on by default; skipped if you press Stop | ready to test |
| 5 | **Resume where it stopped**: every save also records how far the run got (`%APPDATA%\PremiereAutostage\last_run.json`). After a crash, reopen the project and press Resume; it carries on from the last save (a few clips may be redone), through colour, Warp and render. Also works after Stop. **Check Warp analysis**: on the sequence open now, lists nests whose Warp isn't analysed (status not 408), nests with no Warp, Warp twice or not on Position, then asks before redoing them one at a time | ready to test |
| 6 | **All tracks + final sweep**: before colouring, every video track (V1, V2, V3...) is targeted and locked tracks are unlocked (locked again at the end); each clip's own track is targeted again before its Auto click. After colouring, a final sweep reads back every clip on every track and redoes any without Auto (Lumetri missing or still at defaults); what still fails goes on the hand-check list. The **Final sweep (colour + Warp)** button does the same check, plus the Warp check, on the sequence open now and asks before fixing | ready to test |
| 7 | **Install on this PC + taskbar**: offers once to copy itself to `%LOCALAPPDATA%\Programs\PremiereAutostage` with Start menu and desktop shortcuts (button: *Install on this PC + shortcuts*). Its own icon and taskbar identity; progress shows on the taskbar button (green, yellow when paused, red if something needs a look) and the button flashes when a job ends. Pin it: right-click the running button > Pin to taskbar | ready to test |
| 4 | Saving, Stop button, colour/warp/both option, summary | |

---

## Install (once per PC)

You don't need Python or anything else. Just the one `.exe` and a one-time panel install.

1. **Download the tool:**
   https://github.com/eyeconmoments/eyeconapp/releases/download/autostage-latest/PremiereAutostage.exe
   Save it anywhere (e.g. `Documents\PremiereAutostage`). No GitHub login needed.
   **Updates:** when you open the tool it checks for a newer build and offers to update itself
   (or press *Check for updates*). You never need to download it again.
2. **Start it.** Double-click `PremiereAutostage.exe`. Windows may warn
   "Windows protected your PC" because the file isn't signed: click **More info → Run anyway**.
3. **Install the Premiere panel.** Click **Install Premiere panel**. This copies a small panel
   ("Autostage Bridge") into your Adobe extensions folder and allows unsigned panels for your
   Windows user. Nothing is installed system-wide and no admin rights are needed.
4. **Restart Premiere**, then open **Window → Extensions → Autostage Bridge**. It should say
   **Ready (port …)**. Dock it anywhere; it must stay open while the tool runs. Saving your
   workspace keeps it open next time.

Repeat steps 3–4 on each editing PC (and whenever a new version says the panel needs updating).

## Stage 0 test (please run this and paste the log back)

Make a small **test project** (a copy, not a real job) with:

- a sequence named like `Test Wedding Stage 1` containing a few video clips, a still photo,
  a title or Essential Graphics text, an adjustment layer, and **one nested sequence**;
- Lumetri Color added to at least one clip (any settings);
- optionally Warp Stabilizer on the nest (so we can see its settings).

Then:

1. Open that sequence in the timeline.
2. Open the **Lumetri Color** panel with **Basic Correction** expanded, and the **Effect Controls**
   panel. Select the clip that has Lumetri.
3. In Autostage click **Run diagnostics**. Premiere will come to the front for a few seconds
   while screenshots are taken. Don't touch the mouse until the log says **SUMMARY**.
4. Click **Copy log** and paste it into the chat. If something looks odd, also attach the
   `premiere_window_1.png` screenshot from **Open report folder**.

**Warp status test** (tells us how to detect when stabilisation has finished):

1. Remove Warp from the nest if it has it, select the nest, keep **Effect Controls** visible.
2. Drag Warp Stabilizer onto the nest, and straight away click **Watch Warp status (3 min)**.
3. Let it run until analysis finishes (or 3 minutes pass), then **Copy log** and paste it back.

Please do both on **every PC layout you use** (one monitor / two monitors / different scaling),
or at least on the most different two.

## How it works (for the curious)

- **Python app** (`PremiereAutostage.exe`): the window, the job logic and the UI clicks.
- **Autostage Bridge panel** (`cep_panel/`): Premiere has no way for outside programs to run
  scripts, so this panel opens a private connection on your PC (127.0.0.1 only, random port,
  secret token stored in `%APPDATA%\PremiereAutostage\bridge.json`) and runs ExtendScript for the app.
- **ExtendScript + QE DOM** (`app/jsx/autostage.jsx`): finds sequences and clips, duplicates,
  selects, adds effects, reads Lumetri values, saves.
- **Clicking Auto:** Premiere has no scripting command for Lumetri's Auto button, so the tool
  finds the button on screen (via Windows accessibility if Premiere exposes it, otherwise via the
  OCR text recognition built into Windows) and clicks it, then reads the Lumetri values back
  through ExtendScript to confirm Auto actually changed them. Monitors and display scaling are
  detected each run; there are no fixed coordinates.
- Reports and logs go to `Documents\PremiereAutostage\`.

## Rules agreed

- Colour: every clip gets Auto, even if it already has Lumetri (existing Lumetri is reused and
  overwritten). Multicam clips and non-JPEG stills (PNG, TIFF...) are included; JPEG photos are skipped. Skipped: titles, Essential
  Graphics/MOGRTs, Legacy Titles, adjustment layers, colour mattes, black video. Nests get Auto as
  a clip; clips inside nests are never touched. No change after 3 tries → logged "check by hand".
- Warp: nests only (multicam excluded); any existing Warp is removed and a fresh one applied with
  Method = Position, all else default; one at a time; timeout 3× clip duration (minimum 5 min);
  a failed Warp is removed and logged.
- Saving: normal save (Ctrl+S equivalent) every 10 clips and at the end.
- New stage: the highest "Stage N" sequence is pre-selected (you can pick another); the new name is
  the same name with N+1, e.g. "Stage 5 RTSO - COL/STAB/FINAL 15.12.2026" becomes
  "Stage 6 RTSO - COL/STAB/FINAL 15.12.2026", and you can edit it before pressing Start.

## Developer notes

Run from source on Windows: `pip install -r requirements.txt`, then `python autostage.py`.
Unit tests (any OS): `python -m pytest tests`. The `.exe` is built by
`.github/workflows/build-premiere-autostage.yml` on a Windows runner, which also self-tests it.
