/*
 * Autostage ExtendScript library (ES3 - ExtendScript has no JSON, no let/const).
 * Sent by the Python tool before each call; every entry point goes through
 * AS.run(), which always returns a JSON string {ok, result | error}.
 *
 * Stage 0 functions are READ-ONLY: nothing here changes the project.
 */
var AS = {};

AS.LUMETRI_MATCH = 'AE.ADBE Lumetri';
AS.WARP_MATCH = 'AE.ADBE SubspaceStabilizer';
AS.TICKS_PER_SECOND = 254016000000;

AS.quote = function (s) {
    var out = '"';
    for (var i = 0; i < s.length; i++) {
        var ch = s.charAt(i);
        var code = s.charCodeAt(i);
        if (ch === '"') { out += '\\"'; }
        else if (ch === '\\') { out += '\\\\'; }
        else if (ch === '\n') { out += '\\n'; }
        else if (ch === '\r') { out += '\\r'; }
        else if (ch === '\t') { out += '\\t'; }
        else if (code < 32 || code > 126) {
            var hex = code.toString(16);
            while (hex.length < 4) { hex = '0' + hex; }
            out += '\\u' + hex;
        } else { out += ch; }
    }
    return out + '"';
};

AS.json = function (v, depth) {
    depth = depth || 0;
    if (depth > 12) { return '"<too deep>"'; }
    if (v === null || v === undefined) { return 'null'; }
    var t = typeof v;
    if (t === 'number') { return isFinite(v) ? String(v) : 'null'; }
    if (t === 'boolean') { return v ? 'true' : 'false'; }
    if (t === 'string') { return AS.quote(v); }
    if (v instanceof Array) {
        var parts = [];
        for (var i = 0; i < v.length; i++) { parts.push(AS.json(v[i], depth + 1)); }
        return '[' + parts.join(',') + ']';
    }
    if (t === 'object') {
        var props = [];
        for (var k in v) {
            if (v.hasOwnProperty(k) && typeof v[k] !== 'function') {
                props.push(AS.quote(String(k)) + ':' + AS.json(v[k], depth + 1));
            }
        }
        return '{' + props.join(',') + '}';
    }
    return AS.quote(String(v));
};

AS.run = function (fn) {
    try {
        return AS.json({ ok: true, result: fn() });
    } catch (e) {
        return AS.json({ ok: false, error: String(e) + (e && e.line ? ' (jsx line ' + e.line + ')' : '') });
    }
};

/* Safe helpers: Premiere throws on some calls depending on item type. */
AS.safe = function (fn, fallback) {
    try { return fn(); } catch (e) { return (fallback === undefined) ? ('<error: ' + e + '>') : fallback; }
};

AS.short = function (v, max) {
    var s;
    if (v === null || v === undefined) { return null; }
    if (typeof v === 'number' || typeof v === 'boolean') { return v; }
    if (v instanceof Array) {
        var a = [];
        for (var i = 0; i < v.length && i < 8; i++) { a.push(AS.short(v[i], 20)); }
        return a;
    }
    s = String(v);
    max = max || 80;
    return s.length > max ? s.substr(0, max) + '...' : s;
};

AS.ping = function () {
    return { pong: true, version: app.version, build: AS.safe(function () { return app.build; }, null) };
};

AS.listSequences = function () {
    var out = [];
    var seqs = app.project.sequences;
    for (var i = 0; i < seqs.numSequences; i++) {
        var s = seqs[i];
        out.push({
            name: s.name,
            id: s.sequenceID,
            treePath: AS.safe(function () { return s.projectItem.treePath; }, null),
            nodeId: AS.safe(function () { return s.projectItem.nodeId; }, null)
        });
    }
    return out;
};

AS.qeCheck = function () {
    var r = {};
    try {
        app.enableQE();
        r.enabled = (typeof qe !== 'undefined');
    } catch (e) {
        r.enabled = false;
        r.error = String(e);
        return r;
    }
    r.lumetriEffect = AS.safe(function () { return !!qe.project.getVideoEffectByName('Lumetri Color'); });
    r.warpEffect = AS.safe(function () { return !!qe.project.getVideoEffectByName('Warp Stabilizer'); });
    r.qeActiveSequence = AS.safe(function () { return !!qe.project.getActiveSequence(); });
    return r;
};

AS.dumpProps = function (comp) {
    var out = [];
    for (var i = 0; i < comp.properties.numItems; i++) {
        var p = comp.properties[i];
        out.push({
            i: i,
            name: AS.safe(function () { return p.displayName; }),
            value: AS.safe(function () { return AS.short(p.getValue(), 60); }),
            animated: AS.safe(function () { return p.isTimeVarying(); }, null)
        });
    }
    return out;
};

AS.surveySequence = function (seq, maxClips) {
    var r = { name: seq.name, clips: [], truncated: false };
    r.timebase = AS.safe(function () { return Number(seq.timebase); }, null);
    r.fps = r.timebase ? AS.TICKS_PER_SECOND / r.timebase : null;
    r.zeroPoint = AS.safe(function () { return Number(seq.zeroPoint) / AS.TICKS_PER_SECOND; }, 0);
    r.videoTracks = seq.videoTracks.numTracks;
    var count = 0;
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var track = seq.videoTracks[t];
        for (var c = 0; c < track.clips.numItems; c++) {
            if (count >= maxClips) { r.truncated = true; return r; }
            count++;
            var ti = track.clips[c];
            var info = {
                track: t + 1,
                index: c,
                name: ti.name,
                start: ti.start.seconds,
                end: ti.end.seconds,
                type: AS.safe(function () { return ti.type; }, null),
                mediaType: AS.safe(function () { return ti.mediaType; }, null),
                isMGT: AS.safe(function () { return ti.isMGT(); }, null),
                disabled: AS.safe(function () { return ti.disabled; }, null),
                labelColor: AS.safe(function () { return ti.getColorLabel(); }, null),
                components: []
            };
            var pi = AS.safe(function () { return ti.projectItem; }, null);
            if (pi) {
                info.piName = pi.name;
                info.piType = AS.safe(function () { return pi.type; }, null);
                info.isSequence = AS.safe(function () { return pi.isSequence(); }, null);
                info.isMulticam = AS.safe(function () { return pi.isMulticamClip(); }, null);
                info.mediaPath = AS.safe(function () { return pi.getMediaPath(); }, null);
                if (!info.mediaPath && info.isSequence !== true) {
                    info.columns = AS.safe(function () {
                        return AS.short(pi.getProjectColumnsMetadata(), 700);
                    }, null);
                }
            } else {
                info.piName = null;
            }
            for (var k = 0; k < ti.components.numItems; k++) {
                var comp = ti.components[k];
                var dn = AS.safe(function () { return comp.displayName; });
                var mn = AS.safe(function () { return comp.matchName; });
                info.components.push(dn + ' | ' + mn);
                if (mn === AS.LUMETRI_MATCH && !r.lumetriProps) {
                    r.lumetriProps = { clip: ti.name, props: AS.dumpProps(comp) };
                }
                if (mn === AS.WARP_MATCH && !r.warpProps) {
                    r.warpProps = { clip: ti.name, props: AS.dumpProps(comp) };
                }
            }
            r.clips.push(info);
        }
    }
    return r;
};

AS.diagnose = function (maxClips) {
    var r = {};
    r.app = AS.ping();
    var p = app.project;
    r.project = p ? { name: AS.safe(function () { return p.name; }), path: AS.safe(function () { return p.path; }) } : null;
    if (!p) { return r; }
    r.sequences = AS.listSequences();
    var active = AS.safe(function () { return p.activeSequence; }, null);
    r.activeSequence = active ? active.name : null;
    r.qe = AS.qeCheck();
    if (active) { r.survey = AS.surveySequence(active, maxClips || 400); }
    return r;
};

/* ---------------------------------------------------------------------------
 * Stage 1: make the new stage. These functions CHANGE the project.
 * ------------------------------------------------------------------------- */

AS.projectState = function () {
    var p = app.project;
    var path = p ? AS.safe(function () { return p.path; }, '') : '';
    var active = path ? AS.safe(function () { return p.activeSequence; }, null) : null;
    return {
        version: app.version,
        path: path,
        name: path ? p.name : null,
        sequences: path ? AS.listSequences() : [],
        activeId: active ? active.sequenceID : null
    };
};

AS.findSequenceById = function (id) {
    var seqs = app.project.sequences;
    for (var i = 0; i < seqs.numSequences; i++) {
        if (seqs[i].sequenceID === id) { return seqs[i]; }
    }
    return null;
};

AS.parentPath = function (treePath) {
    if (!treePath) { return null; }
    var i = treePath.lastIndexOf('\\');
    return i > 0 ? treePath.substr(0, i) : null;
};

/* treePath looks like \Project.prproj\Bin A\Bin B ; first part is the project itself. */
AS.findBinByPath = function (path) {
    var parts = path.split('\\');
    var names = [];
    for (var i = 0; i < parts.length; i++) { if (parts[i] !== '') { names.push(parts[i]); } }
    var item = app.project.rootItem;
    for (var n = 1; n < names.length; n++) {
        var next = null;
        for (var c = 0; c < item.children.numItems; c++) {
            var ch = item.children[c];
            if (ch.type === ProjectItemType.BIN && ch.name === names[n]) { next = ch; break; }
        }
        if (!next) { return null; }
        item = next;
    }
    return item;
};

AS.countVideoClips = function (seq) {
    var n = 0;
    for (var t = 0; t < seq.videoTracks.numTracks; t++) { n += seq.videoTracks[t].clips.numItems; }
    return n;
};

AS.makeStage = function (sourceId, newName) {
    var r = { steps: [] };
    var src = AS.findSequenceById(sourceId);
    if (!src) { throw new Error('The source sequence is no longer in the project.'); }
    var seqs = app.project.sequences;
    var before = {};
    for (var i = 0; i < seqs.numSequences; i++) {
        if (seqs[i].name.toLowerCase() === newName.toLowerCase()) {
            throw new Error('A sequence named "' + newName + '" already exists.');
        }
        before[seqs[i].sequenceID] = true;
    }
    var srcPath = AS.safe(function () { return src.projectItem.treePath; }, null);
    r.sourceName = src.name;
    r.sourceClips = AS.countVideoClips(src);

    var cloned = src.clone();
    var copy = null;
    seqs = app.project.sequences;
    for (var j = 0; j < seqs.numSequences; j++) {
        if (!before[seqs[j].sequenceID]) { copy = seqs[j]; break; }
    }
    if (!copy) { throw new Error('Premiere did not create a copy (clone returned ' + cloned + ').'); }
    r.steps.push('duplicated as "' + copy.name + '"');

    copy.projectItem.name = newName;
    if (copy.name !== newName) { AS.safe(function () { copy.name = newName; }, null); }
    r.newName = copy.name;
    r.newId = copy.sequenceID;
    if (r.newName !== newName) { throw new Error('Copy made but could not be renamed (it is called "' + r.newName + '").'); }
    r.steps.push('renamed to "' + newName + '"');

    var wantBin = AS.parentPath(srcPath);
    var haveBin = AS.parentPath(AS.safe(function () { return copy.projectItem.treePath; }, null));
    if (wantBin && haveBin !== wantBin) {
        var bin = AS.findBinByPath(wantBin);
        if (bin) {
            copy.projectItem.moveBin(bin);
            r.steps.push('moved to bin ' + wantBin);
        } else {
            r.binWarning = 'could not find bin ' + wantBin + '; the copy is in ' + haveBin;
        }
    }
    r.binPath = AS.parentPath(AS.safe(function () { return copy.projectItem.treePath; }, null));
    r.sourceBinPath = wantBin;

    app.project.openSequence(copy.sequenceID);
    app.project.activeSequence = copy;
    var active = app.project.activeSequence;
    r.isActive = !!active && active.sequenceID === copy.sequenceID;
    r.newClips = AS.countVideoClips(copy);
    return r;
};

AS.saveProject = function () {
    app.project.save();
    return { saved: true, path: app.project.path };
};

/* Read-only: Warp Stabilizer values of the selected clip(s) in the active sequence. */
AS.warpProbe = function () {
    var seq = app.project.activeSequence;
    if (!seq) { return { error: 'no active sequence' }; }
    var sel = seq.getSelection();
    var out = [];
    for (var i = 0; i < sel.length; i++) {
        var ti = sel[i];
        var entry = { clip: ti.name, warp: false };
        for (var k = 0; k < ti.components.numItems; k++) {
            var comp = ti.components[k];
            if (comp.matchName !== AS.WARP_MATCH) { continue; }
            entry.warp = true;
            for (var p = 0; p < comp.properties.numItems; p++) {
                var prop = comp.properties[p];
                var n = AS.safe(function () { return prop.displayName; }, '');
                if (n === 'AnalysisStatusCounter' || n === 'Result' || n === 'Method') {
                    entry[n] = AS.safe(function () { return AS.short(prop.getValue(), 40); });
                }
            }
        }
        out.push(entry);
    }
    return { selected: out };
};

/* ---------------------------------------------------------------------------
 * Stage 2: Lumetri Auto. Clips are addressed by (track, index) and checked
 * against name + start time on every call, so a changed timeline is caught.
 * ------------------------------------------------------------------------- */

AS.BASIC_DEFAULTS = { Temperature: 0, Tint: 0, Saturation: 100, Exposure: 0, Contrast: 0,
                      Highlights: 0, Shadows: 0, Whites: 0, Blacks: 0 };

AS.listClips = function (seqId) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('Sequence not found.'); }
    var r = AS.surveySequence(seq, 100000);
    delete r.lumetriProps;
    delete r.warpProps;
    for (var i = 0; i < r.clips.length; i++) {
        var c = r.clips[i];
        var comps = c.components.join('\n');
        c.hasLumetri = comps.indexOf(AS.LUMETRI_MATCH) >= 0;
        c.hasWarp = comps.indexOf(AS.WARP_MATCH) >= 0;
    }
    return r;
};

AS.getClip = function (seq, t, i, name, start) {
    var track = seq.videoTracks[t - 1];
    var ti = track ? track.clips[i] : null;
    if (!ti || ti.name !== name || Math.abs(ti.start.seconds - start) > 0.01) {
        throw new Error('The timeline changed: clip "' + name + '" is no longer at V' + t + ' #' + i + '.');
    }
    return ti;
};

AS.lumetriComponents = function (ti) {
    var out = [];
    for (var k = 0; k < ti.components.numItems; k++) {
        if (ti.components[k].matchName === AS.LUMETRI_MATCH) { out.push(ti.components[k]); }
    }
    return out;
};

/* First occurrence of each Basic Correction name (Basic Correction comes first in Lumetri). */
AS.readLumetri = function (comp) {
    var r = { values: {}, analytics: null, progress: null };
    for (var p = 0; p < comp.properties.numItems; p++) {
        var prop = comp.properties[p];
        var n = AS.safe(function () { return prop.displayName; }, '');
        if (AS.BASIC_DEFAULTS.hasOwnProperty(n) && !r.values.hasOwnProperty(n)) {
            r.values[n] = AS.safe(function () { return Number(prop.getValue()); }, null);
        } else if (n === 'Auto Tone Analytics Data') {
            r.analytics = AS.safe(function () { return String(prop.getValue()); }, null);
        } else if (n === 'SemanticAutoTone Progress') {
            r.progress = AS.safe(function () { return prop.getValue(); }, null);
        }
    }
    return r;
};

AS.resetBasic = function (comp) {
    var done = {};
    for (var p = 0; p < comp.properties.numItems; p++) {
        var prop = comp.properties[p];
        var n = AS.safe(function () { return prop.displayName; }, '');
        if (AS.BASIC_DEFAULTS.hasOwnProperty(n) && !done[n]) {
            done[n] = true;
            AS.safe(function () { prop.setValue(AS.BASIC_DEFAULTS[n], true); }, null);
        }
    }
};

AS.addLumetriQE = function (t, i, ti) {
    app.enableQE();
    var effect = qe.project.getVideoEffectByName('Lumetri Color');
    if (!effect) { throw new Error('QE could not find the "Lumetri Color" effect. Is Lumetri Color installed?'); }
    var qseq = qe.project.getActiveSequence();
    if (!qseq) { throw new Error('QE has no active sequence. Make sure the sequence is open in Premiere\'s timeline.'); }
    var qtrack = qseq.getVideoTrackAt(t - 1);
    if (!qtrack) { throw new Error('QE could not find video track V' + t + '.'); }
    var found = null;
    var debugItems = [];
    /* Pass 1: direct index — same clip position in both APIs.
       QE includes Empty gaps; scripting API does not, so the raw index can differ.
       Guard with both name AND start-time (0.5 s) to reject same-name neighbours. */
    var byIndex = AS.safe(function () { return qtrack.getItemAt(i); }, null);
    if (byIndex && AS.safe(function () { return byIndex.type; }, '') !== 'Empty') {
        var indexName = AS.safe(function () { return byIndex.name; }, '');
        var indexSecs = AS.safe(function () { return Number(byIndex.start.secs); }, null);
        debugItems.push(indexName + '@idx' + i + '(' + (indexSecs !== null ? indexSecs.toFixed(3) : '?') + 's)');
        if (indexName === ti.name && indexSecs !== null && Math.abs(indexSecs - ti.start.seconds) < 0.5) {
            found = byIndex;
        }
    }
    /* Pass 2 + 3 combined: single scan of all QE items, collecting name+time candidates
       (Pass 2) and time-only candidates (Pass 3).
       Speed: scan a window of ±25 items around i first; full scan only if window misses.
       QE includes empty gaps so the QE index for scripting clip i is i + (gap count before i);
       the window covers the common case without reading all 400+ items. */
    if (!found) {
        var numItems = AS.safe(function () { return qtrack.numItems; }, 0);
        var p2found = null, p3candidates = [];

        var scanRange = function (from, to) {
            for (var k = from; k <= to; k++) {
                var it = qtrack.getItemAt(k);
                if (AS.safe(function () { return it.type; }, '') === 'Empty') { continue; }
                var itName = AS.safe(function () { return it.name; }, '');
                var secs = AS.safe(function () { return Number(it.start.secs); }, null);
                debugItems.push(itName + '@' + (secs !== null ? secs.toFixed(3) : '?'));
                if (secs !== null && Math.abs(secs - ti.start.seconds) < 0.5) {
                    if (!p2found && itName === ti.name) { p2found = it; }
                    p3candidates.push({ item: it, secs: secs, name: itName });
                }
            }
        };

        /* Window pass: i-5 … i+25 covers gaps that push the QE index above i. */
        scanRange(Math.max(0, i - 5), Math.min(numItems - 1, i + 25));
        /* Full scan only when the window turned up nothing. */
        if (!p2found && p3candidates.length === 0) {
            var wStart = Math.max(0, i - 5), wEnd = Math.min(numItems - 1, i + 25);
            for (var kf = 0; kf < numItems; kf++) {
                if (kf >= wStart && kf <= wEnd) { continue; }
                var itf = qtrack.getItemAt(kf);
                if (AS.safe(function () { return itf.type; }, '') === 'Empty') { continue; }
                var itfName = AS.safe(function () { return itf.name; }, '');
                var secsf = AS.safe(function () { return Number(itf.start.secs); }, null);
                debugItems.push(itfName + '@' + (secsf !== null ? secsf.toFixed(3) : '?'));
                if (secsf !== null && Math.abs(secsf - ti.start.seconds) < 0.5) {
                    if (!p2found && itfName === ti.name) { p2found = itf; }
                    p3candidates.push({ item: itf, secs: secsf, name: itfName });
                }
            }
        }
        if (p2found) {
            found = p2found;
        } else if (p3candidates.length === 1) {
            found = p3candidates[0].item;   /* time-only fallback for nests */
        } else if (p3candidates.length > 1) {
            var candNames = [];
            for (var pc = 0; pc < p3candidates.length; pc++) {
                candNames.push('"' + p3candidates[pc].name + '"@' + p3candidates[pc].secs.toFixed(3) + 's');
            }
            throw new Error('QE match is ambiguous for clip "' + ti.name + '" at ' +
                ti.start.seconds.toFixed(3) + 's on V' + t + ': candidates are [' +
                candNames.join(', ') + ']. Will not add effect to avoid hitting the wrong clip.');
        }
    }
    if (!found) {
        throw new Error('QE could not find clip "' + ti.name + '" on V' + t +
            ' (index=' + i + ', start=' + ti.start.seconds.toFixed(3) + 's). ' +
            'QE items on V' + t + ': [' + debugItems.join(', ') + ']. ' +
            'This can happen if the sequence was not properly activated or if the clip is a graphic/title.');
    }
    found.addVideoEffect(effect);
    return true;
};

/* Select one clip (only), park the playhead in its middle, make sure it has
   Lumetri, then reset Basic Correction so a working Auto click is visible. */
AS.prepareColour = function (seqId, t, i, name, start) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('The new sequence is no longer in the project.'); }
    if (!app.project.activeSequence || app.project.activeSequence.sequenceID !== seqId) {
        app.project.openSequence(seqId);
        app.project.activeSequence = seq;
    }
    var ti = AS.getClip(seq, t, i, name, start);
    var r = { added: false };
    if (AS.lumetriComponents(ti).length === 0) {
        /* addLumetriQE now throws with a descriptive message on failure. */
        AS.addLumetriQE(t, i, ti);
        r.added = true;
        /* Brief pause: Premiere can take a moment to reflect the add in the scripting DOM. */
        $.sleep(300);
        ti = AS.getClip(seq, t, i, name, start);
        var verifyComps = AS.lumetriComponents(ti);
        if (verifyComps.length === 0) {
            /* Scan ±2 neighbours on the same track to detect a wrong-clip add. */
            var track0 = seq.videoTracks[t - 1];
            var neighborNote = '';
            for (var nc = Math.max(0, i - 2); nc <= Math.min(track0.clips.numItems - 1, i + 2); nc++) {
                if (nc === i) { continue; }
                var nbr = track0.clips[nc];
                var nbrComps = AS.lumetriComponents(nbr);
                if (nbrComps.length > 0) {
                    neighborNote = ' Lumetri appears on the neighbouring clip "' + nbr.name +
                        '" at ' + nbr.start.seconds.toFixed(3) + 's instead — ' +
                        'removing it now and stopping the run.';
                    AS.safe(function () { nbrComps[nbrComps.length - 1].remove(); }, null);
                    break;
                }
            }
            throw new Error('Lumetri Color was not found on "' + name + '" (V' + t +
                ', start=' + start.toFixed(3) + 's) after QE reported success.' + neighborNote +
                ' Check that the clip is a real video clip and not a gap or graphic element.');
        }
    }
    var comps = AS.lumetriComponents(ti);
    if (comps.length === 0) { throw new Error('Lumetri Color was added but does not show on the clip.'); }
    r.lumetriCount = comps.length;
    // Lumetri edits the selected clip only if its track is targeted (V3 untargeted = Auto lands elsewhere).
    AS.safe(function () { seq.videoTracks[t - 1].setTargeted(true, true); }, null);
    var sel = seq.getSelection();
    for (var s = 0; s < sel.length; s++) { AS.safe(function () { sel[s].setSelected(false, false); }, null); }
    ti.setSelected(true, true);
    var mid = (Number(ti.start.ticks) + Number(ti.end.ticks)) / 2;
    AS.safe(function () { seq.setPlayerPosition(String(Math.round(mid))); }, null);
    r.before = AS.readLumetri(comps[0]);
    AS.resetBasic(comps[0]);
    r.reset = AS.readLumetri(comps[0]);
    return r;
};

AS.readClipLumetri = function (seqId, t, i, name, start) {
    var ti = AS.getClip(AS.findSequenceById(seqId), t, i, name, start);
    var comps = AS.lumetriComponents(ti);
    if (comps.length === 0) { throw new Error('Clip has no Lumetri Color.'); }
    var r = AS.readLumetri(comps[0]);
    r.selected = AS.safe(function () { return ti.isSelected(); }, null);
    return r;
};

/* The sequence open in the timeline and where its playhead is (read-only). */
AS.activeInfo = function () {
    var seq = app.project.activeSequence;
    if (!seq) { return null; }
    var tb = AS.safe(function () { return Number(seq.timebase); }, null);
    return {
        id: seq.sequenceID,
        name: seq.name,
        playhead: AS.safe(function () { return seq.getPlayerPosition().seconds; }, 0),
        fps: tb ? AS.TICKS_PER_SECOND / tb : null,
        zeroPoint: AS.safe(function () { return Number(seq.zeroPoint) / AS.TICKS_PER_SECOND; }, 0)
    };
};

/* ---------------------------------------------------------------------------
 * Stage 3: Warp Stabilizer on nests, one at a time.
 * ------------------------------------------------------------------------- */

AS.WARP_POSITION = 0;   // Method popup: 0 Position, 1 Position/Scale/Rotation, 2 Perspective, 3 Subspace Warp

AS.warpComponents = function (ti) {
    var out = [];
    for (var k = 0; k < ti.components.numItems; k++) {
        if (ti.components[k].matchName === AS.WARP_MATCH) { out.push(ti.components[k]); }
    }
    return out;
};

AS.qeItemFor = function (t, ti) {
    app.enableQE();
    var qtrack = qe.project.getActiveSequence().getVideoTrackAt(t - 1);
    for (var k = 0; k < qtrack.numItems; k++) {
        var it = qtrack.getItemAt(k);
        if (AS.safe(function () { return it.type; }, '') === 'Empty') { continue; }
        var secs = AS.safe(function () { return Number(it.start.secs); }, null);
        if (it.name === ti.name && secs !== null && Math.abs(secs - ti.start.seconds) < 0.5 / 24) { return it; }
    }
    return null;
};

AS.methodsOf = function (obj) {
    var names = [];
    AS.safe(function () {
        var m = obj.reflect.methods;
        for (var i = 0; i < m.length; i++) { names.push(String(m[i].name)); }
    }, null);
    return names.join(',');
};

AS.selectOnly = function (seq, ti) {
    var sel = seq.getSelection();
    for (var s = 0; s < sel.length; s++) { AS.safe(function () { sel[s].setSelected(false, false); }, null); }
    ti.setSelected(true, true);
    var mid = (Number(ti.start.ticks) + Number(ti.end.ticks)) / 2;
    AS.safe(function () { seq.setPlayerPosition(String(Math.round(mid))); }, null);
};

/* Remove every Warp Stabilizer from the clip. Tries the methods Premiere versions offer. */
AS.removeWarp = function (seqId, t, i, name, start) {
    var seq = AS.findSequenceById(seqId);
    var ti = AS.getClip(seq, t, i, name, start);
    var r = { before: AS.warpComponents(ti).length, how: [] };
    if (r.before === 0) { r.after = 0; return r; }
    var comps = AS.warpComponents(ti);
    for (var c = 0; c < comps.length; c++) {
        if (typeof comps[c].remove === 'function') {
            AS.safe(function () { comps[c].remove(); r.how.push('component.remove'); }, null);
        }
    }
    ti = AS.getClip(seq, t, i, name, start);
    if (AS.warpComponents(ti).length > 0) {
        var q = AS.qeItemFor(t, ti);
        if (q) {
            r.qeItemMethods = AS.methodsOf(q);
            var n = AS.safe(function () { return q.numComponents; }, 0);
            for (var k = n - 1; k >= 0; k--) {
                var qc = AS.safe(function () { return q.getComponentAt(k); }, null);
                if (!qc) { continue; }
                var qn = AS.safe(function () { return qc.name; }, '');
                if (qn !== 'Warp Stabilizer') { continue; }
                if (!r.qeComponentMethods) { r.qeComponentMethods = AS.methodsOf(qc); }
                if (AS.safe(function () { qc.remove(); return true; }, false) === true) { r.how.push('qe component.remove'); }
                else if (AS.safe(function () { q.removeComponent(qc); return true; }, false) === true) { r.how.push('qe removeComponent'); }
            }
        }
    }
    ti = AS.getClip(seq, t, i, name, start);
    r.after = AS.warpComponents(ti).length;
    return r;
};

AS.readWarp = function (comp) {
    var r = {};
    for (var p = 0; p < comp.properties.numItems; p++) {
        var prop = comp.properties[p];
        var n = AS.safe(function () { return prop.displayName; }, '');
        if (n === 'AnalysisStatusCounter' || n === 'Result' || n === 'Method') {
            r[n] = AS.safe(function () { return prop.getValue(); }, null);
        }
    }
    return r;
};

AS.setWarpMethod = function (comp, value) {
    for (var p = 0; p < comp.properties.numItems; p++) {
        var prop = comp.properties[p];
        if (AS.safe(function () { return prop.displayName; }, '') === 'Method') {
            prop.setValue(value, true);
            return true;
        }
    }
    return false;
};

/* Select only this nest, add a fresh Warp Stabilizer, set Method = Position. */
AS.applyWarp = function (seqId, t, i, name, start) {
    var seq = AS.findSequenceById(seqId);
    if (!app.project.activeSequence || app.project.activeSequence.sequenceID !== seqId) {
        app.project.openSequence(seqId);
        app.project.activeSequence = seq;
    }
    var ti = AS.getClip(seq, t, i, name, start);
    AS.selectOnly(seq, ti);
    var before = AS.warpComponents(ti).length;
    var q = AS.qeItemFor(t, ti);
    if (!q) { throw new Error('QE could not find the clip to add Warp Stabilizer.'); }
    q.addVideoEffect(qe.project.getVideoEffectByName('Warp Stabilizer'));
    ti = AS.getClip(seq, t, i, name, start);
    var comps = AS.warpComponents(ti);
    if (comps.length <= before) { throw new Error('Warp Stabilizer was not added.'); }
    var w = comps[comps.length - 1];
    AS.setWarpMethod(w, AS.WARP_POSITION);
    var state = AS.readWarp(w);
    state.count = comps.length;
    return state;
};

AS.warpState = function (seqId, t, i, name, start) {
    var ti = AS.getClip(AS.findSequenceById(seqId), t, i, name, start);
    var comps = AS.warpComponents(ti);
    if (comps.length === 0) { return { present: false }; }
    var r = AS.readWarp(comps[comps.length - 1]);
    r.present = true;
    r.count = comps.length;
    return r;
};

/* ---------------------------------------------------------------------------
 * Stage 4: mark In at the start and Out at the end of the sequence.
 * ------------------------------------------------------------------------- */
AS.markWholeSequence = function (seqId) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('Sequence not found.'); }
    if (!app.project.activeSequence || app.project.activeSequence.sequenceID !== seqId) {
        app.project.openSequence(seqId);
        app.project.activeSequence = seq;
    }
    var endTicks = String(seq.end);
    var endSecs = Number(endTicks) / AS.TICKS_PER_SECOND;
    seq.setInPoint('0');
    seq.setOutPoint(endTicks);
    var inS = AS.safe(function () { return seq.getInPointAsTime().seconds; },
                      AS.safe(function () { return Number(seq.getInPoint()); }, null));
    var outS = AS.safe(function () { return seq.getOutPointAsTime().seconds; },
                       AS.safe(function () { return Number(seq.getOutPoint()); }, null));
    if (inS === null || Math.abs(inS) > 0.05 || outS === null || Math.abs(outS - endSecs) > 0.1) {
        // Older builds take seconds instead of ticks.
        seq.setInPoint(0);
        seq.setOutPoint(endSecs);
        inS = AS.safe(function () { return seq.getInPointAsTime().seconds; },
                      AS.safe(function () { return Number(seq.getInPoint()); }, null));
        outS = AS.safe(function () { return seq.getOutPointAsTime().seconds; },
                       AS.safe(function () { return Number(seq.getOutPoint()); }, null));
    }
    return { name: seq.name, inSeconds: inS, outSeconds: outS, endSeconds: endSecs,
             ok: inS !== null && Math.abs(inS) <= 0.05 && outS !== null && Math.abs(outS - endSecs) <= 0.1 };
};

/* ---------------------------------------------------------------------------
 * Resume after a crash, and the Warp analysis check.
 * ------------------------------------------------------------------------- */
/* Find a sequence by id (or, failing that, by its exact name), open it, make it active. */
AS.openSeq = function (seqId, name) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) {
        var hits = [];
        for (var i = 0; i < app.project.sequences.numSequences; i++) {
            if (app.project.sequences[i].name === name) { hits.push(app.project.sequences[i]); }
        }
        if (hits.length !== 1) { return null; }
        seq = hits[0];
    }
    if (!app.project.activeSequence || app.project.activeSequence.sequenceID !== seq.sequenceID) {
        app.project.openSequence(seq.sequenceID);
        app.project.activeSequence = seq;
    }
    return { id: seq.sequenceID, name: seq.name };
};

/* Warp state of every clip that carries Warp Stabilizer. */
AS.warpReport = function (seqId) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('Sequence not found.'); }
    var out = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var track = seq.videoTracks[t];
        for (var c = 0; c < track.clips.numItems; c++) {
            var ti = track.clips[c];
            var comps = AS.warpComponents(ti);
            if (comps.length === 0) { continue; }
            var w = AS.readWarp(comps[comps.length - 1]);
            out.push({ track: t + 1, index: c, name: ti.name, start: ti.start.seconds,
                       count: comps.length, counter: w.AnalysisStatusCounter,
                       method: w.Method, result: w.Result });
        }
    }
    return out;
};

/* ---------------------------------------------------------------------------
 * Colour: target every video track; final sweep report.
 * ------------------------------------------------------------------------- */
/* Target every video track (V1, V2, V3...) and unlock locked ones. Returns what it did. */
AS.targetAllVideo = function (seqId) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('Sequence not found.'); }
    var r = { tracks: seq.videoTracks.numTracks, targeted: [], failed: [], unlocked: [], stillLocked: [] };
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var tr = seq.videoTracks[t];
        var ok = AS.safe(function () { tr.setTargeted(true, true); return tr.isTargeted(); }, false);
        (ok ? r.targeted : r.failed).push('V' + (t + 1));
        if (AS.safe(function () { return tr.isLocked(); }, false)) {
            AS.safe(function () { tr.setLocked(false); }, null);
            (AS.safe(function () { return tr.isLocked(); }, true) ? r.stillLocked : r.unlocked).push('V' + (t + 1));
        }
    }
    return r;
};

AS.relock = function (seqId, names) {
    var seq = AS.findSequenceById(seqId);
    for (var k = 0; k < names.length; k++) {
        var t = Number(String(names[k]).replace('V', '')) - 1;
        AS.safe(function () { seq.videoTracks[t].setLocked(true); }, null);
    }
    return true;
};

AS.isDefaultBasic = function (values) {
    for (var n in AS.BASIC_DEFAULTS) {
        if (AS.BASIC_DEFAULTS.hasOwnProperty(n) && values.hasOwnProperty(n) && values[n] !== null &&
                Math.abs(values[n] - AS.BASIC_DEFAULTS[n]) > 0.01) { return false; }
    }
    return true;
};

/* Set the Premiere label color of one clip. label: 0=none, 1=Violet, 2=Iris, 3=Caribbean,
 * 4=Lavender, 5=Cerulean, 6=Forest, 7=Rose, 8=Mango. Best-effort: returns ok:false on error. */
AS.setClipLabel = function (seqId, t, i, name, start, label) {
    try {
        var ti = AS.getClip(AS.findSequenceById(seqId), t, i, name, start);
        if (!ti) { return { ok: false, reason: 'clip not found' }; }
        ti.setColorLabel(label);
        return { ok: true };
    } catch (e) {
        return { ok: false, reason: String(e) };
    }
};

/* For every clip on every video track: has it got Lumetri, and has Auto been applied? */
AS.colourReport = function (seqId) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('Sequence not found.'); }
    var out = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var track = seq.videoTracks[t];
        for (var c = 0; c < track.clips.numItems; c++) {
            var ti = track.clips[c];
            var comps = AS.lumetriComponents(ti);
            var e = { track: t + 1, index: c, name: ti.name, start: ti.start.seconds,
                      hasLumetri: comps.length > 0, autoPressed: false, changed: false };
            if (comps.length) {
                var l = AS.readLumetri(comps[0]);
                e.changed = !AS.isDefaultBasic(l.values);
                e.autoPressed = /mAutoTonePressed"?\s*:\s*true/.test(String(l.analytics || ''));
            }
            e.coloured = e.hasLumetri && (e.changed || e.autoPressed);
            out.push(e);
        }
    }
    return out;
};

/* Return clips that have more than one Lumetri Color effect.
   For each extra (index >= 1) report whether its Basic Correction values are all at default.
   Only extras with all-default values are safe to auto-remove. */
AS.duplicateLumetriReport = function (seqId) {
    var seq = AS.findSequenceById(seqId);
    if (!seq) { throw new Error('Sequence not found.'); }
    var out = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var track = seq.videoTracks[t];
        for (var c = 0; c < track.clips.numItems; c++) {
            var ti = track.clips[c];
            var comps = AS.lumetriComponents(ti);
            if (comps.length < 2) { continue; }
            var extras = [];
            for (var e = 1; e < comps.length; e++) {
                var l = AS.readLumetri(comps[e]);
                extras.push({ index: e, allDefault: AS.isDefaultBasic(l.values) });
            }
            out.push({ track: t + 1, clipIndex: c, name: ti.name,
                       start: ti.start.seconds, count: comps.length, extras: extras });
        }
    }
    return out;
};

/* Remove Lumetri effects at the given component indices (1-based, in reverse order so indices stay valid). */
AS.removeDuplicateLumetri = function (seqId, t, c, name, start, extraIndices) {
    var seq = AS.findSequenceById(seqId);
    var ti = AS.getClip(seq, t, c, name, start);
    var comps = AS.lumetriComponents(ti);
    /* Sort descending so removing by index doesn't shift remaining ones. */
    var sorted = extraIndices.slice().sort(function (a, b) { return b - a; });
    var removed = 0;
    for (var i = 0; i < sorted.length; i++) {
        var idx = sorted[i];
        if (idx < comps.length && typeof comps[idx].remove === 'function') {
            AS.safe(function () { comps[idx].remove(); }, null);
            removed++;
        }
    }
    return { removed: removed };
};
