/*
 * Voice Editor - the Premiere side (ES3: ExtendScript has no JSON, let or const).
 * The panel calls VE.run('name', args...), which returns "ok|message" or "error|message".
 */
var VE = {};

VE.sentenceStart = null;
VE.lastEdit = null;   // where our last edit sits in the undo history, so "undo" takes it back in one go
VE.MUST_BE_OPEN = 'Open a sequence in the timeline first.';

// The steps of a longer job. What the timeline looks like after each is remembered, so that taking the job back can
// never take back something the user did in between.
VE.STEPS = { talkBegin: true, talkCut: true, talkMend: true, talkClose: true, talkCameras: true, talkFetch: true, talkForget: true, talkArrange: true };
VE.stepDone = function (name) {
    if (VE.STEPS[name] && VE.talkJob) { VE.attempt(function () { VE.talkJob.last = VE.shape(VE.talkSequence()); }, null); }
};

VE.run = function (name) {
    var args = [];
    for (var i = 1; i < arguments.length; i++) { args.push(arguments[i]); }
    try {
        app.enableQE();
        var before = VE.undoIndex();
        var message = VE.commands[name].apply(VE.commands, args);
        var after = VE.undoIndex();
        if (name !== 'undo' && name !== 'redo' && before !== null && after !== null && after > before) {
            VE.lastEdit = { from: before, to: after };
        }
        VE.stepDone(name);
        return 'ok|' + message;
    } catch (e) {
        VE.stepDone(name);
        return 'error|' + (e && e.message ? e.message : String(e));
    }
};

VE.attempt = function (fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
};

VE.undoIndex = function () {
    return VE.attempt(function () {
        var n = Number(qe.project.undoStackIndex());
        return isNaN(n) ? null : n;
    }, null);
};

VE.seq = function () {
    var s = app.project ? app.project.activeSequence : null;
    if (!s) { throw new Error(VE.MUST_BE_OPEN); }
    return s;
};

VE.ticks = function (time) { return Number(time.ticks); };

VE.playhead = function (seq) { return VE.ticks(seq.getPlayerPosition()); };

VE.frame = function (seq) { return Number(seq.timebase); };

/* Nearest frame boundary, never before the start. */
VE.snap = function (seq, ticks) {
    var f = VE.frame(seq);
    return Math.max(0, Math.round(ticks / f) * f);
};

VE.movePlayhead = function (seq, ticks) {
    seq.setPlayerPosition(String(VE.snap(seq, ticks)));
};

VE.tracks = function (list) {
    var out = [];
    for (var i = 0; i < list.numTracks; i++) {
        out.push({
            index: i,
            track: list[i],
            targeted: VE.attempt(function () { return !!list[i].isTargeted(); }, false),
            locked: VE.attempt(function () { return !!list[i].isLocked(); }, false)
        });
    }
    return out;
};

VE.clipAt = function (track, ticks) {
    for (var i = 0; i < track.clips.numItems; i++) {
        var c = track.clips[i];
        if (VE.ticks(c.start) <= ticks && ticks < VE.ticks(c.end)) { return c; }
    }
    return null;
};

/*
 * The picture clip to work on: a selected clip under the playhead, else the lowest clip there on a
 * targeted track (the talking head normally sits under any B-roll), else the lowest clip there.
 */
VE.pick = function (seq, ticks) {
    var all = VE.tracks(seq.videoTracks);
    var first = null, targeted = null;
    for (var i = 0; i < all.length; i++) {
        if (all[i].locked) { continue; }
        var c = VE.clipAt(all[i].track, ticks);
        if (!c) { continue; }
        var hit = { index: i, track: all[i].track, clip: c };
        if (VE.attempt(function () { return c.isSelected(); }, false)) { return hit; }
        if (!first) { first = hit; }
        if (!targeted && all[i].targeted) { targeted = hit; }
    }
    if (!first) { throw new Error('There is no video clip under the playhead.'); }
    return targeted || first;
};

VE.nodeId = function (clip) {
    return VE.attempt(function () { return clip.projectItem.nodeId; }, null);
};

/* The sound that belongs to a picture clip: same source, same place on the timeline. */
VE.soundOf = function (seq, clip) {
    var out = [];
    var id = VE.nodeId(clip);
    if (id === null) { return out; }
    var all = VE.tracks(seq.audioTracks);
    for (var i = 0; i < all.length; i++) {
        if (all[i].locked) { continue; }
        var a = VE.clipAt(all[i].track, VE.ticks(clip.start));
        if (a && VE.nodeId(a) === id && VE.ticks(a.start) === VE.ticks(clip.start) && VE.ticks(a.end) === VE.ticks(clip.end)) {
            out.push({ index: i, clip: a });
        }
    }
    return out;
};

VE.selected = function (seq) {
    var out = [];
    var lists = [seq.videoTracks, seq.audioTracks];
    for (var l = 0; l < 2; l++) {
        for (var t = 0; t < lists[l].numTracks; t++) {
            var clips = lists[l][t].clips;
            for (var i = 0; i < clips.numItems; i++) {
                if (clips[i].isSelected()) { out.push({ clip: clips[i], video: l === 0 }); }
            }
        }
    }
    return out;
};

/* Selected clips, or the clip under the playhead with its sound. */
VE.selectedOrCurrent = function (seq) {
    var sel = VE.selected(seq);
    if (sel.length) { return sel; }
    var hit = VE.pick(seq, VE.playhead(seq));
    var out = [{ clip: hit.clip, video: true }];
    var sound = VE.soundOf(seq, hit.clip);
    for (var i = 0; i < sound.length; i++) { out.push({ clip: sound[i].clip, video: false }); }
    return out;
};

/* Cuts one track. The playhead must already be at ticks. Returns true if a cut was made. */
VE.cutTrack = function (seq, isVideo, index, ticks) {
    var track = (isVideo ? seq.videoTracks : seq.audioTracks)[index];
    var clip = VE.clipAt(track, ticks);
    if (!clip || VE.ticks(clip.start) === ticks) { return false; }
    var q = qe.project.getActiveSequence();
    var qTrack = isVideo ? q.getVideoTrackAt(index) : q.getAudioTrackAt(index);
    // Premiere's own text for the playhead time, so frame rate, drop frame and start time are all right.
    qTrack.razor(q.CTI.timecode, true, true);
    var after = VE.clipAt(track, ticks);
    if (!after || VE.ticks(after.start) !== ticks) { throw new Error('Premiere did not make the cut.'); }
    return true;
};

/* Cuts the picked clip and its sound; returns the piece after the cut. */
VE.cutPicked = function (seq, ticks) {
    var hit = VE.pick(seq, ticks);
    var sound = VE.soundOf(seq, hit.clip);
    VE.cutTrack(seq, true, hit.index, ticks);
    for (var i = 0; i < sound.length; i++) { VE.cutTrack(seq, false, sound[i].index, ticks); }
    return { index: hit.index, track: hit.track, clip: VE.clipAt(hit.track, ticks) };
};

VE.component = function (clip, matchName, displayName) {
    for (var i = 0; i < clip.components.numItems; i++) {
        var c = clip.components[i];
        if (c.matchName === matchName || c.displayName === displayName) { return c; }
    }
    return null;
};

/* Motion is Position, Scale, ... in that order in every language. */
VE.motion = function (clip, propIndex) {
    var m = VE.component(clip, 'AE.ADBE Motion', 'Motion');
    if (!m) { throw new Error('That clip has no Motion settings.'); }
    var p = m.properties[propIndex];
    if (VE.attempt(function () { return p.isTimeVarying(); }, false)) {
        throw new Error('That clip has keyframes on ' + p.displayName + ', so I left it alone.');
    }
    return p;
};
VE.POSITION = 0;
VE.SCALE = 1;

VE.near = function (a, b) { return Math.abs(a - b) < 0.0005; };

VE.setPosition = function (clip, x, y) {
    var p = VE.motion(clip, VE.POSITION);
    p.setValue([x, y], true);
    var now = p.getValue();
    if (!VE.near(now[0], x) || !VE.near(now[1], y)) { throw new Error('Premiere did not move the clip.'); }
};

VE.shift = function (clip, dx, dy) {
    var v = VE.motion(clip, VE.POSITION).getValue();
    VE.setPosition(clip, v[0] + dx, v[1] + dy);
};

/* Video clips to reframe: the selected ones, or the one under the playhead. */
VE.pictures = function (seq) {
    var sel = VE.selected(seq), out = [];
    for (var i = 0; i < sel.length; i++) { if (sel[i].video) { out.push(sel[i].clip); } }
    return out.length ? out : [VE.pick(seq, VE.playhead(seq)).clip];
};

VE.sounds = function (seq) {
    var items = VE.selectedOrCurrent(seq), out = [];
    for (var i = 0; i < items.length; i++) { if (!items[i].video) { out.push(items[i].clip); } }
    if (!out.length) { throw new Error('That clip has no sound to change.'); }
    return out;
};

VE.quote = function (text) {
    var out = '"';
    for (var i = 0; i < text.length; i++) {
        var code = text.charCodeAt(i), ch = text.charAt(i);
        if (ch === '"' || ch === '\\') { out += '\\' + ch; }
        else if (code < 32 || code > 126) { out += '\\u' + ('000' + code.toString(16)).slice(-4); }
        else { out += ch; }
    }
    return out + '"';
};

VE.seconds = function (ticks) { return Math.round(ticks / 254016000) / 1000; };

/* ---- looks: the picture effects and settings of some clips, saved to use again */

/* The value as text the panel can read. */
VE.text = function (v) {
    if (v === null || v === undefined) { return 'null'; }
    if (typeof v === 'boolean') { return String(v); }
    if (typeof v === 'number') { return isFinite(v) ? String(v) : 'null'; }
    if (typeof v === 'string') { return VE.quote(v); }
    if (typeof v.length === 'number') {
        var parts = [];
        for (var i = 0; i < v.length; i++) { parts.push(VE.text(v[i])); }
        return '[' + parts.join(',') + ']';
    }
    return 'null';
};

VE.same = function (a, b) {
    if (a && b && typeof a === 'object' && typeof b === 'object' && a.length === b.length) {
        for (var i = 0; i < a.length; i++) { if (!VE.same(a[i], b[i])) { return false; } }
        return true;
    }
    if (typeof a === 'number' && typeof b === 'number') { return Math.abs(a - b) <= 0.001 * Math.max(1, Math.abs(a)); }
    return VE.text(a) === VE.text(b);
};

/* Colours come out of getValue as one huge number that can't be put back, so they are read as [alpha, r, g, b]. */
VE.isColour = function (v) { return typeof v === 'number' && Math.abs(v) > 1e12; };

/* Picture clips in the order they are seen: those starting between from and to, or else the selected ones or the current one. */
VE.lookClips = function (seq, from, to) {
    var out = [], current = null;
    if (from === null) {
        for (var s = 0, sel = VE.selected(seq), any = false; s < sel.length; s++) { any = any || sel[s].video; }
        if (!any) { current = VE.pick(seq, VE.playhead(seq)); return [current]; }
    }
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var clips = seq.videoTracks[t].clips;
        if (VE.attempt(function () { return seq.videoTracks[t].isLocked(); }, false)) { continue; }
        for (var i = 0; i < clips.numItems; i++) {
            var start = VE.ticks(clips[i].start);
            // Half a frame of room, as the times went through seconds.
            if (from === null ? clips[i].isSelected() : (start >= from - VE.frame(seq) / 2 && start < to - VE.frame(seq) / 2)) {
                out.push({ index: t, clip: clips[i] });
            }
        }
    }
    if (!out.length) { throw new Error('There are no video clips there.'); }
    out.sort(function (a, b) { return VE.ticks(a.clip.start) - VE.ticks(b.clip.start) || a.index - b.index; });
    return out;
};

/* Sounds in the same stretch that don't belong to one of the clips: a whoosh, some music. */
VE.soundsUnder = function (seq, clips, from, to) {
    var out = [];
    for (var t = 0; t < seq.audioTracks.numTracks; t++) {
        var list = seq.audioTracks[t].clips;
        for (var i = 0; i < list.numItems; i++) {
            var a = list[i], start = VE.ticks(a.start), own = false;
            if (from === null ? !a.isSelected() : (start < from - VE.frame(seq) / 2 || start >= to - VE.frame(seq) / 2)) { continue; }
            for (var c = 0; c < clips.length; c++) {
                if (VE.nodeId(a) !== null && VE.nodeId(a) === VE.nodeId(clips[c].clip)) { own = true; }
            }
            if (!own) { out.push(a); }
        }
    }
    return out;
};

VE.between = function (a, b, part) {
    if (typeof a === 'number') { return a + (b - a) * part; }
    var out = [];
    for (var i = 0; i < a.length; i++) { out.push(a[i] + (b[i] - a[i]) * part); }
    return out;
};

VE.time = function (ticks) {
    var t = new Time();
    t.ticks = String(ticks);
    return t;
};

/*
 * Premiere won't say how a keyframe eases, so a glide that isn't straight is kept as it moves, with a keyframe
 * every other frame.
 */
VE.glide = function (p, a, b, frame) {
    var from = VE.ticks(a), to = VE.ticks(b), extra = [];
    var first = p.getValueAtKey(a), last = p.getValueAtKey(b);
    if (typeof first !== 'number' && !(first && typeof first === 'object')) { return extra; }
    if (to - from > 250 * frame) { return extra; }
    for (var q = 1, straight = true; q < 4; q++) {
        if (!VE.same(p.getValueAtTime(VE.time(Math.round(from + (to - from) * q / 4))), VE.between(first, last, q / 4))) { straight = false; }
    }
    for (var t = from + 2 * frame; !straight && t < to - frame / 2; t += 2 * frame) { extra.push([t, p.getValueAtTime(VE.time(t))]); }
    return extra;
};

VE.readEffects = function (clip, seq) {
    var effects = [];
    for (var e = 0; e < clip.components.numItems; e++) {
        var c = clip.components[e], settings = [];
        for (var s = 0; s < c.properties.numItems; s++) {
            settings.push(VE.attempt(function () { return VE.readSetting(c.properties[s], VE.ticks(clip.inPoint), VE.frame(seq)); }, 'null'));
        }
        effects.push('{"match":' + VE.quote(String(c.matchName)) + ',"name":' + VE.quote(String(c.displayName)) + ',"settings":[' + settings.join(',') + ']}');
    }
    return '[' + effects.join(',') + ']';
};

VE.readSetting = function (p, from, frame) {
    if (VE.attempt(function () { return p.isTimeVarying(); }, false)) {
        var times = p.getKeys(), keys = [];
        for (var k = 0; times && k < times.length; k++) {
            // Keyframes count from the start of the footage, so keep how far into the clip they are.
            var some = [[VE.ticks(times[k]), p.getValueAtKey(times[k])]];
            if (k + 1 < times.length) { some = some.concat(VE.glide(p, times[k], times[k + 1], frame)); }
            for (var n = 0; n < some.length; n++) { keys.push('[' + (some[n][0] - from) + ',' + VE.text(some[n][1]) + ']'); }
        }
        return '{"keys":[' + keys.join(',') + ']}';
    }
    var v = p.getValue();
    return VE.isColour(v) ? '{"colour":' + VE.text(p.getColorValue()) + '}' : '{"value":' + VE.text(v) + '}';
};

/* Returns false if Premiere did not take the setting. */
VE.writeSetting = function (p, saved, from) {
    if (VE.attempt(function () { return p.isTimeVarying(); }, false)) { p.setTimeVarying(false); }
    if (saved.colour) {
        var c = saved.colour;
        if (VE.text(p.getColorValue()) !== VE.text(c)) { p.setColorValue(c[0], c[1], c[2], c[3], true); }
        return VE.text(p.getColorValue()) === VE.text(c);
    }
    if (saved.keys) {
        p.setTimeVarying(true);
        var wanted = {};
        for (var k = 0; k < saved.keys.length; k++) {
            var time = VE.time(from + saved.keys[k][0]);
            wanted[time.ticks] = true;
            p.addKey(time);
            p.setValueAtKey(time, saved.keys[k][1], true);
        }
        // Turning keyframes on can add one of its own.
        var now = p.getKeys() || [];
        for (var n = now.length - 1; n >= 0; n--) { if (!wanted[now[n].ticks]) { p.removeKey(now[n]); } }
        return (p.getKeys() || []).length === saved.keys.length;
    }
    if (saved.value === null) { return true; }
    if (!VE.same(p.getValue(), saved.value)) { p.setValue(saved.value, true); }
    return VE.same(p.getValue(), saved.value);
};

/* The nth effect of this kind on the clip, or null. */
VE.effect = function (clip, matchName, nth) {
    for (var i = 0; i < clip.components.numItems; i++) {
        if (clip.components[i].matchName === matchName && nth-- === 0) { return clip.components[i]; }
    }
    return null;
};

VE.addEffect = function (trackIndex, clip, name) {
    var effect = qe.project.getVideoEffectByName(name);
    if (!effect) { return; }
    var track = qe.project.getActiveSequence().getVideoTrackAt(trackIndex);
    for (var i = 0; i < track.numItems; i++) {
        var item = track.getItemAt(i);
        if (String(item.type) !== 'Empty' && VE.ticks(item.start) === VE.ticks(clip.start)) { item.addVideoEffect(effect); return; }
    }
};

/* trackIndex is null for a sound, which only keeps the effects every sound has. */
VE.writeEffects = function (clip, effects, trackIndex, miss) {
    var count = {}, found = [], e;
    for (e = 0; e < effects.length; e++) {
        var nth = count['_' + effects[e].match] || 0;
        count['_' + effects[e].match] = nth + 1;
        found.push(nth);
        if (trackIndex !== null && !VE.effect(clip, effects[e].match, nth)) {
            VE.attempt(function () { VE.addEffect(trackIndex, clip, effects[e].name); }, null);
        }
    }
    for (e = 0; e < effects.length; e++) {
        var c = VE.effect(clip, effects[e].match, found[e]);
        if (!c) { miss(effects[e].name); continue; }
        for (var s = 0; s < effects[e].settings.length && s < c.properties.numItems; s++) {
            var saved = effects[e].settings[s];
            if (saved && !VE.attempt(function () { return VE.writeSetting(c.properties[s], saved, VE.ticks(clip.inPoint)); }, false)) { miss(effects[e].name); }
        }
    }
};

VE.findMedia = function (bin, path) {
    for (var i = 0; i < bin.children.numItems; i++) {
        var item = bin.children[i];
        if (item.children && item.children.numItems) {
            var inside = VE.findMedia(item, path);
            if (inside) { return inside; }
        } else if (VE.attempt(function () { return String(item.getMediaPath()); }, '') === path) { return item; }
    }
    return null;
};

/* Puts the sound on an audio track that is free there, never over anything. Returns the new clip, or null. */
VE.placeSound = function (seq, sound, start) {
    var root = app.project.rootItem, item = VE.findMedia(root, sound.path), all = VE.tracks(seq.audioTracks);
    if (!item) {
        VE.attempt(function () { app.project.importFiles([sound.path], true, root, false); }, null);
        item = VE.findMedia(root, sound.path);
    }
    if (!item) { return null; }
    for (var t = 0; t < all.length; t++) {
        var clips = all[t].track.clips, free = !all[t].locked;
        for (var i = 0; i < clips.numItems; i++) {
            if (VE.ticks(clips[i].start) < start + sound.length && VE.ticks(clips[i].end) > start) { free = false; }
        }
        if (!free) { continue; }
        var oldIn = VE.attempt(function () { return item.getInPoint(); }, null), oldOut = VE.attempt(function () { return item.getOutPoint(); }, null);
        try {
            item.setInPoint(String(sound.from), 4);   // text is ticks, a number is seconds
            item.setOutPoint(String(sound.from + sound.length), 4);
            all[t].track.overwriteClip(item, start / 254016000000);
        } finally {
            if (oldIn && oldOut) { VE.attempt(function () { item.setInPoint(oldIn.ticks, 4); item.setOutPoint(oldOut.ticks, 4); }, null); }
        }
        return VE.clipAt(all[t].track, start + VE.frame(seq) / 2);
    }
    return null;
};

/* ---- talking videos: these work on the whole video or between the sequence's In and Out points */

/* {from, to} in ticks. */
VE.part = function (seq, whole) {
    if (whole) { return { from: 0, to: Number(seq.end) }; }
    var from = Number(seq.getInPoint()), to = Number(seq.getOutPoint());   // unset ones are a large negative number
    if (!(from >= 0) || !(to > from)) { throw new Error('Mark the part first: press I at the start and O at the end. Or choose Whole video.'); }
    return { from: VE.snap(seq, from * 254016000000), to: VE.snap(seq, to * 254016000000) };
};

/*
 * The stretches with pictures all along, as [from, to]. An empty space ends one: what comes after is another video.
 * join: a space of under five seconds is what a cut left behind, inside one video.
 */
VE.blocks = function (seq, join) {
    var all = [], out = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        for (var i = 0, clips = seq.videoTracks[t].clips; i < clips.numItems; i++) { all.push([VE.ticks(clips[i].start), VE.ticks(clips[i].end)]); }
    }
    all.sort(function (a, b) { return a[0] - b[0]; });
    for (var n = 0; n < all.length; n++) {
        var last = out[out.length - 1];
        if (last && all[n][0] <= last[1] + (join ? 5 * 254016000000 : 0)) { last[1] = Math.max(last[1], all[n][1]); } else { out.push(all[n]); }
    }
    return out;
};

VE.isMuted = function (track) { return VE.attempt(function () { return !!track.isMuted(); }, false); };

/*
 * The clips in a stretch as {video, index, clip, together}. together: has to be cut along with the talking, which is
 * every picture, the sound that came with one, and the sound of the talking itself. Music and effects are not.
 */
VE.stretch = function (seq, from, to) {
    var out = [], nodes = {}, talk = {}, any = false, lists = [seq.videoTracks, seq.audioTracks], i;
    for (var l = 0; l < 2; l++) {
        for (var t = 0; t < lists[l].numTracks; t++) {
            // They are in order, so go straight to the first one in the stretch and stop after the last.
            var clips = lists[l][t].clips, count = clips.numItems;
            for (i = VE.firstEnding(clips, from); i < count; i++) {
                if (VE.ticks(clips[i].start) >= to) { break; }
                var id = VE.nodeId(clips[i]);
                if (l === 0 && id !== null) { nodes['_' + id] = true; }
                out.push({ video: l === 0, index: t, clip: clips[i], together: l === 0 || !!nodes['_' + id] });
                if (l === 1 && nodes['_' + id] && !clips[i].disabled && !VE.isMuted(lists[l][t])) { talk[t] = any = true; }
            }
        }
    }
    // Sound recorded apart from the picture: it is on the first track with any sound.
    for (i = 0; i < out.length && !any; i++) {
        if (!out[i].video && !out[i].clip.disabled && !VE.isMuted(seq.audioTracks[out[i].index])) { talk[out[i].index] = any = true; }
    }
    if (!any) { throw new Error('There is no sound of anybody talking between your In and Out points.'); }
    for (i = 0; i < out.length; i++) { if (!out[i].video && talk[out[i].index]) { out[i].together = true; } }
    return { clips: out, talk: talk };
};

/* The first track above the lowest picture that has pictures nearly all along the stretch, or null. */
VE.secondCamera = function (seq, from, to) {
    var clips = VE.stretch(seq, from, to).clips, low = null, covered = {};
    for (var i = 0; i < clips.length; i++) {
        if (!clips[i].video) { continue; }
        var t = clips[i].index;
        if (low === null) { low = t; }
        covered[t] = (covered[t] || 0) + Math.min(to, VE.ticks(clips[i].clip.end)) - Math.max(from, VE.ticks(clips[i].clip.start));
        if (t > low && covered[t] >= (to - from) * 0.7) { return t; }
    }
    return null;
};

VE.countFades = function (seq) {
    var n = 0;
    for (var v = 0; v < seq.videoTracks.numTracks; v++) { n += VE.attempt(function () { return seq.videoTracks[v].transitions.numItems; }, 0); }
    for (var a = 0; a < seq.audioTracks.numTracks; a++) { n += VE.attempt(function () { return seq.audioTracks[a].transitions.numItems; }, 0); }
    return n;
};

/* What the timeline looks like, to tell whether undoing really brought it back. */
VE.shape = function (seq) {
    var out = [], lists = [seq.videoTracks, seq.audioTracks];
    for (var l = 0; l < 2; l++) {
        for (var t = 0; t < lists[l].numTracks; t++) {
            for (var i = 0, clips = lists[l][t].clips; i < clips.numItems; i++) { out.push(clips[i].start.ticks + '-' + clips[i].end.ticks); }
            out.push('/');
        }
    }
    return out.join();
};

/* The sequence the cutting began on, so nothing happens to another one opened meanwhile. */
/* Which pictures are switched off, in order, to put them back after an undo. */
VE.states = function (seq) {
    var out = [];
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        for (var i = 0, clips = seq.videoTracks[t].clips; i < clips.numItems; i++) { out.push(!!clips[i].disabled); }
    }
    return out;
};
VE.setStates = function (seq, states) {
    for (var t = 0, n = 0; t < seq.videoTracks.numTracks; t++) {
        for (var i = 0, clips = seq.videoTracks[t].clips; i < clips.numItems; i++, n++) {
            if (!!clips[i].disabled !== states[n]) { clips[i].disabled = states[n]; }
        }
    }
};

/* The clip that ends where this one starts, or null. */
VE.clipBefore = function (track, clip) {
    for (var i = 0; i < track.clips.numItems; i++) { if (VE.ticks(track.clips[i].end) === VE.ticks(clip.start)) { return track.clips[i]; } }
    return null;
};

/* Whether a clip goes on where the one before it stopped: the same footage, with nothing taken out. */
VE.carriesOn = function (seq, last, clip) {
    var on = VE.ticks(last.inPoint) + VE.ticks(last.end) - VE.ticks(last.start);
    return VE.nodeId(last) === VE.nodeId(clip) && Math.abs(on - VE.ticks(clip.inPoint)) <= VE.frame(seq) / 2;
};
VE.isJump = function (seq, track, clip) {
    var last = VE.clipBefore(track, clip);
    return !!last && !VE.carriesOn(seq, last, clip);
};

/* The number of the first clip that ends after a time. The clips of a track are in order. */
VE.firstEnding = function (clips, at) {
    var first = 0, after = clips.numItems;
    while (first < after) {
        var half = Math.floor((first + after) / 2);
        if (VE.ticks(clips[half].end) <= at) { first = half + 1; } else { after = half; }
    }
    return first;
};

/* What a clip is made from: its file, or its name if it has none. */
VE.footage = function (clip) {
    return VE.attempt(function () { return String(clip.projectItem.getMediaPath()); }, '') || String(clip.name);
};

VE.talkSequence = function () {
    var seq = VE.seq();
    if (!VE.talkJob || seq.sequenceID !== VE.talkJob.id) { throw new Error('You opened another sequence while I was cutting.'); }
    return seq;
};

VE.moveTo = function (seq, clip, target) {
    var by = target - VE.ticks(clip.start);
    if (Math.abs(by) < VE.frame(seq) / 2) { return; }   // it may have come along with the clip it is linked to
    clip.move(VE.time(by));
    if (Math.abs(VE.ticks(clip.start) - target) > VE.frame(seq) / 2) { throw new Error('Premiere did not move a clip where it should go.'); }
};

/* The clip that starts at a time, or null. */
VE.startingAt = function (seq, track, at) {
    for (var i = 0; i < track.clips.numItems; i++) {
        if (Math.abs(VE.ticks(track.clips[i].start) - at) <= VE.frame(seq) / 2) { return track.clips[i]; }
    }
    return null;
};

VE.moveFrom = function (seq, track, from, to) {
    var clip = VE.startingAt(seq, track, from);
    if (clip) { VE.moveTo(seq, clip, to); }   // or it already came along with the clip it is linked to
};

/* Whether something that isn't about to move itself (those are after far) is there. */
VE.overlaps = function (track, from, to, far) {
    for (var i = 0; i < track.clips.numItems; i++) {
        var start = VE.ticks(track.clips[i].start), stop = VE.ticks(track.clips[i].end);
        if (start < to - 1000000 && stop > from + 1000000 && start < far && start !== from) { return true; }
    }
    return false;
};

VE.blockAt = function (blocks, pieces) {
    for (var b = 0; b < blocks.length; b++) {
        for (var i = 0; i < pieces.length; i++) { if (pieces[i][0] === blocks[b][0]) { return b; } }
    }
    throw new Error('I lost track of where the video starts.');
};

/* Where everything on the timeline before the end of the videos is, to notice if something moves by itself. */
VE.starts = function (seq) {
    var out = [], lists = [seq.videoTracks, seq.audioTracks], end = VE.talkJob.end;
    for (var l = 0; l < 2; l++) {
        for (var t = 0; t < lists[l].numTracks; t++) {
            for (var i = 0; i < lists[l][t].clips.numItems; i++) { if (VE.ticks(lists[l][t].clips[i].start) < end) { out.push(t + ':' + lists[l][t].clips[i].start.ticks); } }
        }
    }
    return out.join();
};

/* What the panel would make of text from readEffects: ExtendScript has no JSON. The text is all ours. */
VE.panel = function (text) { return eval('(' + text + ')'); };

/* Puts part of some footage on a track, in another label colour. */
VE.place = function (item, track, from, length, at, plain) {
    var oldIn = VE.attempt(function () { return item.getInPoint(); }, null), oldOut = VE.attempt(function () { return item.getOutPoint(); }, null);
    var label = VE.attempt(function () { return item.getColorLabel(); }, null);
    try {
        // A clip on the timeline keeps the colour its footage had when it was put there.
        if (label !== null && !plain) { VE.attempt(function () { item.setColorLabel(label === 7 ? 15 : 7); }, null); }
        item.setInPoint(String(from), 4);
        item.setOutPoint(String(from + length), 4);
        track.overwriteClip(item, at / 254016000000);
    } finally {
        if (oldIn && oldOut) { VE.attempt(function () { item.setInPoint(oldIn.ticks, 4); item.setOutPoint(oldOut.ticks, 4); }, null); }
        if (label !== null) { VE.attempt(function () { item.setColorLabel(label); }, null); }
    }
};

/*
 * The holes in the upper camera, where an earlier version of this panel took its shots out. Footage counts as the
 * upper camera if at least two of its clips run in step with the same footage under them.
 */
VE.missingShots = function (seq, from, to) {
    var rows = [], pairs = {}, blocks = VE.blocks(seq, true), out = [], frame = VE.frame(seq), t, i, b, k;
    for (t = 0; t < seq.videoTracks.numTracks; t++) {
        rows.push([]);
        for (i = 0; i < seq.videoTracks[t].clips.numItems; i++) {
            var clip = seq.videoTracks[t].clips[i];
            rows[t].push({ clip: clip, start: VE.ticks(clip.start), end: VE.ticks(clip.end), first: VE.ticks(clip.inPoint), node: VE.nodeId(clip) });
        }
    }
    function within(row, a, z) {
        var some = [];
        for (var n = 0; n < row.length && row[n].start < z; n++) { if (row[n].end > a) { some.push(row[n]); } }
        return some;
    }
    var videos = [];
    for (b = 0; b < blocks.length; b++) {
        var video = { from: blocks[b][0], to: blocks[b][1], low: null, above: [] };
        for (t = 0; t < rows.length; t++) {
            var here = within(rows[t], video.from, video.to);
            if (!here.length) { continue; }
            if (!video.low) { video.low = here; } else { video.above.push({ track: t, clips: here }); }
        }
        for (t = 0; t < video.above.length; t++) {
            for (i = 0; i < video.above[t].clips.length; i++) {
                var c = video.above[t].clips[i], under = within(video.low, c.start, c.end)[0];
                if (!under || c.node === null || under.node === null || c.node === under.node) { continue; }
                c.key = '_' + under.node + '>' + c.node + '>' + Math.round(((c.first - c.start) - (under.first - under.start)) / frame);
                if (!pairs[c.key]) { pairs[c.key] = { by: (c.first - c.start) - (under.first - under.start), count: 0, node: under.node }; }
                pairs[c.key].count++;
            }
        }
        videos.push(video);
    }
    for (b = 0; b < videos.length; b++) {
        for (t = 0; t < videos[b].above.length; t++) {
            var row = videos[b].above[t], cameras = {}, any = false;
            for (i = 0; i < row.clips.length; i++) {
                var pair = pairs[row.clips[i].key];
                if (pair && pair.count > 1) { any = true; cameras['_' + pair.node] = cameras['_' + pair.node] || { by: pair.by, like: row.clips[i].clip }; }
            }
            if (!any) { continue; }
            for (k = 0; k < videos[b].low.length; k++) {
                var l = videos[b].low[k], camera = cameras['_' + l.node], at = Math.max(l.start, from), stop = Math.min(l.end, to);
                if (!camera || stop <= at) { continue; }
                var full = within(row.clips, at, stop);
                full.push({ start: stop, end: stop });
                for (i = 0; i < full.length; i++) {
                    var first = l.first + at - l.start + camera.by;
                    if (full[i].start - at > frame / 2 && first >= 0) { out.push({ track: row.track, item: camera.like.projectItem, node: VE.nodeId(camera.like), like: camera.like, first: first, at: at, length: full[i].start - at }); }
                    at = Math.max(at, full[i].end);
                }
            }
            break;
        }
    }
    return out;
};

VE.commands = {
    /* What the panel needs to know before it cuts. Times in ticks. */
    talkPart: function (whole, join) {
        var seq = VE.seq(), part = VE.part(seq, whole), found = VE.stretch(seq, part.from, part.to), frame = VE.frame(seq);
        var cuts = [], jumps = [], changes = [], switched = [], shots = [], blocks = [], videos = [], holes = [], all = VE.blocks(seq, join), tracks = {}, i, t, c, last;
        // Each clip is read once, into plain numbers: every question to Premiere takes time, and there can be hundreds of clips.
        for (i = 0; i < found.clips.length; i++) {
            var f = found.clips[i];
            if (!f.video && !found.talk[f.index]) { continue; }
            c = { start: VE.ticks(f.clip.start), end: VE.ticks(f.clip.end) };
            if (f.video) {
                c.off = !!f.clip.disabled;
                shots.push(c.start, c.end);
                (tracks[f.index] = tracks[f.index] || []).push(c);
                continue;
            }
            c.node = VE.nodeId(f.clip);
            c.first = VE.ticks(f.clip.inPoint);
            c.track = f.index;
            if (c.start > part.from) {
                cuts.push(c.start);
                if (last && c.start - last.end < 5 * 254016000000 && last.track === c.track && (last.end !== c.start || last.node !== c.node || Math.abs(last.first + last.end - last.start - c.first) > frame / 2)) { jumps.push(c.start); }
            }
            last = c;
        }
        var pieces = join ? VE.blocks(seq) : [];
        for (var b = 0; b < all.length; b++) {
            var from = Math.max(all[b][0], part.from), to = Math.min(all[b][1], part.to);
            if (to <= from) { continue; }
            blocks.push('[' + from + ',' + to + ']');
            videos.push('[' + all[b] + ']');
            for (i = 0; i + 1 < pieces.length; i++) {
                if (pieces[i][1] > from && pieces[i + 1][0] < to) { holes.push('[' + pieces[i][1] + ',' + pieces[i + 1][0] + ']'); }
            }
            // Where it changes from one camera to the other already. The cameras are found as in VE.secondCamera.
            var low = null, any = false;
            for (t = 0; t < seq.videoTracks.numTracks; t++) {
                var covered = 0, here = [], list = tracks[t] || [];
                // The videos come in order, so what is before this one isn't needed again.
                while (list.length && list[0].end <= from) { list.shift(); }
                for (i = 0; i < list.length && list[i].start < to; i++) {
                    here.push(list[i]);
                    covered += Math.min(to, list[i].end) - Math.max(from, list[i].start);
                }
                if (!here.length) { continue; }
                if (low === null) { low = t; continue; }
                if (covered < (to - from) * 0.7) { continue; }
                for (i = 0; i < here.length; i++) {
                    if (i && here[i].off !== here[i - 1].off) { changes.push(here[i].start); }
                    any = any || here[i].off;
                }
                break;
            }
            switched.push(any);
        }
        return '{"from":' + part.from + ',"to":' + part.to + ',"frame":' + frame + ',"cuts":[' + cuts.join(',') + '],"holes":[' + holes.join(',') + '],"jumps":[' + jumps.join(',') + '],"changes":[' + changes.join(',') + '],"switched":[' + switched.join(',') + '],"shots":[' + shots.join(',') + '],"blocks":[' + blocks.join(',') +
            '],"videos":[' + videos.join(',') + '],"end":' + Number(seq.end) + ',"premiere":' + VE.quote(VE.attempt(function () { return String(app.path); }, '')) + '}';
    },

    /* The footage in the part, for the panel to remember what was done to it: {sequence, copy, used: {path: [from, to, ...]}}, in seconds. */
    talkUsed: function (whole) {
        var seq = VE.seq(), part = VE.part(seq, whole), clips = VE.stretch(seq, part.from, part.to).clips, used = {}, paths = [], out = [], i;
        for (i = 0; i < clips.length; i++) {
            if (!clips[i].video) { continue; }
            var c = clips[i].clip, path = VE.footage(c), first = VE.ticks(c.inPoint);
            if (!used['_' + path]) { used['_' + path] = []; paths.push(path); }
            used['_' + path].push(VE.seconds(first), VE.seconds(first + VE.ticks(c.end) - VE.ticks(c.start)));
        }
        for (i = 0; i < paths.length; i++) { out.push(VE.quote(paths[i]) + ':[' + used['_' + paths[i]].join(',') + ']'); }
        var job = VE.talkJob && VE.talkJob.id === seq.sequenceID ? VE.talkJob.copyId : '';
        return '{"sequence":' + VE.quote(String(seq.sequenceID)) + ',"copy":' + VE.quote(String(job)) + ',"used":{' + out.join(',') + '}}';
    },

    /*
     * The video under the playhead, asked every few seconds, so with as few questions to Premiere as can be. looks: whether
     * it seems to have been cut or switched already, going by the clip there and the ones beside it.
     */
    talkNow: function () {
        var seq = VE.seq(), at = VE.playhead(seq), clip = null, cut = false, switched = false, from, to, t, i, c;
        for (t = 0; t < seq.videoTracks.numTracks; t++) {
            var clips = seq.videoTracks[t].clips, count = clips.numItems;
            if (!clip) {
                i = VE.firstEnding(clips, at);
                if (i === count || VE.ticks(clips[i].start) > at) { continue; }
                clip = clips[i];
                from = VE.ticks(clip.start);
                to = VE.ticks(clip.end);
                if (i && VE.ticks(clips[i - 1].end) === from) { cut = VE.carriesOn(seq, clips[i - 1], clip) === false; from = VE.ticks(clips[i - 1].start); }
                if (i + 1 < count && VE.ticks(clips[i + 1].start) === to) { cut = cut || VE.carriesOn(seq, clip, clips[i + 1]) === false; to = VE.ticks(clips[i + 1].end); }
                continue;
            }
            // The other camera: shown in some places and hidden in others.
            var shown = 0, off = false, nodes = {}, again = false;
            for (i = VE.firstEnding(clips, from); i < count; i++) {
                c = clips[i];
                if (VE.ticks(c.start) >= to) { break; }
                if (c.disabled) { off = true; continue; }
                var node = '_' + VE.nodeId(c);
                again = again || !!nodes[node];
                nodes[node] = true;
                shown += Math.min(to, VE.ticks(c.end)) - Math.max(from, VE.ticks(c.start));
            }
            if (off || (again && shown < to - from - VE.frame(seq))) { switched = true; }
            if (off || shown) { break; }
        }
        return '{"sequence":' + VE.quote(String(seq.sequenceID)) + ',"undone":' + VE.quote(String(VE.undone || '')) + ',"path":' + (clip ? VE.quote(VE.footage(clip)) : '""') +
            ',"at":' + (clip ? VE.seconds(VE.ticks(clip.inPoint) + at - VE.ticks(clip.start)) : 0) + ',"looks":{"pauses":' + cut + ',"cameras":' + switched + '}}';
    },

    /* Saves the sound of the talking, without the music, as a wav. */
    talkSound: function (path, preset, whole) {
        var seq = VE.seq(), part = VE.part(seq, whole), talk = VE.stretch(seq, part.from, part.to).talk, muted = [];
        try {
            for (var t = 0; t < seq.audioTracks.numTracks; t++) {
                if (!talk[t] && !VE.isMuted(seq.audioTracks[t])) { muted.push(t); seq.audioTracks[t].setMute(1); }
            }
            return String(seq.exportAsMediaDirect(new File(path).fsName, new File(preset).fsName, whole ? 0 : 1));   // everything, or In to Out
        } finally {
            for (var m = 0; m < muted.length; m++) { seq.audioTracks[muted[m]].setMute(0); }
        }
    },

    /* Keeps a copy of the sequence, as Premiere may not remember as many steps as this takes. Returns its name. */
    talkBegin: function (whole, join) {
        var seq = VE.seq(), part = VE.part(seq, whole), clips = VE.stretch(seq, part.from, part.to).clips;
        for (var i = 0; i < clips.length; i++) {
            var track = (clips[i].video ? seq.videoTracks : seq.audioTracks)[clips[i].index];
            if (clips[i].together && VE.attempt(function () { return track.isLocked(); }, false)) {
                throw new Error('Unlock ' + (clips[i].video ? 'V' : 'A') + (clips[i].index + 1) + ' first, or it would lose sync.');
            }
        }
        var old = {}, all = app.project.sequences, name = seq.name + ' (before cuts)', copy = null, s;
        for (s = 0; s < all.numSequences; s++) { old[all[s].sequenceID] = true; }
        seq.clone();
        for (s = 0; s < all.numSequences; s++) { if (!old[all[s].sequenceID]) { copy = all[s]; } }
        if (!copy) { throw new Error('Premiere did not make the safety copy, so I left everything alone.'); }
        copy.name = name;
        if (VE.seq().sequenceID !== seq.sequenceID) { app.project.openSequence(seq.sequenceID); }
        VE.commands.deselect();
        VE.talkJob = { id: seq.sequenceID, copy: name, copyId: copy.sequenceID, name: seq.name, part: part, whole: whole, join: join, blocks: VE.blocks(seq, join), end: Number(seq.end), from: VE.undoIndex(), shape: VE.shape(seq), states: VE.states(seq), fades: VE.countFades(seq) };
        return name;
    },

    /* Cuts these ranges out and leaves the holes. Later ones first, as [from, to] in ticks. */
    talkCut: function (ranges) {
        var seq = VE.talkSequence(), few = 6 * VE.frame(seq);
        for (var r = 0; r < ranges.length; r++) {
            var cut = {};
            for (var e = 1; e >= 0; e--) {
                var at = ranges[r][e], clips = VE.stretch(seq, ranges[r][0], ranges[r][1]).clips;
                VE.movePlayhead(seq, at);
                for (var i = 0; i < clips.length; i++) {
                    if (clips[i].together && VE.ticks(clips[i].clip.start) < at && at < VE.ticks(clips[i].clip.end)) {
                        VE.cutTrack(seq, clips[i].video, clips[i].index, at);
                        if (clips[i].video) { cut[clips[i].index] = true; }
                    }
                }
            }
            var inside = VE.stretch(seq, ranges[r][0], ranges[r][1]).clips;
            for (var n = inside.length - 1; n >= 0; n--) {
                if (inside[n].together) { VE.attempt(function () { inside[n].clip.remove(false, false); }, null); }   // it may have gone with its picture
            }
            // A few frames left of a shot that was cut goes too, if there is a picture under it.
            var beside = VE.stretch(seq, ranges[r][0] - 1, ranges[r][1] + 1).clips;
            for (n = 0; n < beside.length; n++) {
                var c = beside[n].clip, from = VE.ticks(c.start), under = false;
                if (!beside[n].video || !cut[beside[n].index] || VE.ticks(c.end) - from > few) { continue; }
                for (i = 0; i < beside[n].index; i++) {
                    var low = VE.clipAt(seq.videoTracks[i], from);
                    // (A picture that is just as short isn't under it: the video itself is that short there.)
                    under = under || (low !== null && VE.ticks(low.end) >= VE.ticks(c.end) && (VE.ticks(low.start) < from || VE.ticks(low.end) > VE.ticks(c.end)));
                }
                // If the shot goes on beside it, it isn't left over: the cameras are lined up again afterwards.
                var track = seq.videoTracks[beside[n].index], after = VE.clipAt(track, VE.ticks(c.end));
                if ((after && VE.ticks(after.start) === VE.ticks(c.end)) || VE.clipBefore(track, c)) { continue; }
                if (under) { c.remove(false, false); }
            }
        }
        return '';
    },

    /*
     * Closes the holes. What follows moves up as far as the first empty space, so other videos further along stay where
     * they are. Sound that began before the first hole, like music, stays put.
     */
    talkClose: function (ranges) {
        var seq = VE.talkSequence(), job = VE.talkJob, lists = [seq.videoTracks, seq.audioTracks], nodes = {};
        function gone(time) {   // how much was cut out between the start of its video and this
            for (var b = 0, sum = 0; b < job.blocks.length; b++) {
                if (time < job.blocks[b][0] || time > job.blocks[b][1]) { continue; }
                for (var r = 0; r < ranges.length; r++) {
                    if (ranges[r][0] >= job.blocks[b][0]) { sum += Math.max(0, Math.min(time, ranges[r][1]) - ranges[r][0]); }
                }
                return sum;
            }
            return 0;
        }
        // Everything is worked out before anything moves, as a clip can bring the one it is linked to along.
        var plans = [], t, i;
        for (var l = 0; l < 2; l++) {
            for (t = 0; t < lists[l].numTracks; t++) {
                var track = lists[l][t], plan = [], free = 0, synced = l === 0;
                for (i = 0; i < track.clips.numItems; i++) {
                    var start = VE.ticks(track.clips[i].start), stop = VE.ticks(track.clips[i].end), own = l === 0 || !!nodes['_' + VE.nodeId(track.clips[i])];
                    if (l === 0) { nodes['_' + VE.nodeId(track.clips[i])] = true; }
                    var target = start - gone(start);
                    if (target < free) {
                        if (own) { throw new Error('Two clips would end up on top of each other.'); }
                        target = free;   // music that follows other music
                    }
                    synced = synced || own;
                    if (target !== start) { plan.push([i, target]); }
                    free = target + stop - start;
                }
                if (!plan.length) { continue; }
                if (VE.attempt(function () { return track.isLocked(); }, false)) {
                    if (!synced) { continue; }
                    throw new Error('Unlock ' + (l ? 'A' : 'V') + (t + 1) + ' first, or it would lose sync.');
                }
                plans.push({ track: track, moves: plan });
            }
        }
        // The order on a track doesn't change, so neither do the numbers.
        for (t = 0; t < plans.length; t++) {
            for (i = 0; i < plans[t].moves.length; i++) { VE.moveTo(seq, plans[t].track.clips[plans[t].moves[i][0]], plans[t].moves[i][1]); }
        }
        for (t = 0; t < plans.length; t++) {
            for (i = 0; i < plans[t].moves.length; i++) {
                if (Math.abs(VE.ticks(plans[t].track.clips[plans[t].moves[i][0]].start) - plans[t].moves[i][1]) > VE.frame(seq) / 2) { throw new Error('Premiere moved a clip by itself.'); }
            }
        }
        if (!job.whole) { seq.setOutPoint((job.part.to - gone(job.part.to)) / 254016000000); }
        VE.movePlayhead(seq, job.part.from);
        return '';
    },

    /*
     * Puts back shots of the upper camera that an earlier version took out, some at a time. Answers how many there are
     * still to go. Each is made after the end of everything, where the sound that Premiere brings along does no harm.
     */
    talkMend: function () {
        var seq = VE.talkSequence(), job = VE.talkJob, part = VE.part(seq, job.whole);
        if (!job.missing) { job.missing = VE.missingShots(seq, part.from, part.to); job.styles = {}; }
        if (!job.missing.length) { return '0'; }
        var count = VE.starts(seq).split(',').length, end = Number(seq.end), lists = [seq.videoTracks, seq.audioTracks];
        for (var n = 0; n < 10 && job.missing.length; n++) {
            var shot = job.missing.pop(), track = seq.videoTracks[shot.track], at = Number(seq.end), made = null, key = shot.track + '_' + shot.node, l, t, i;
            if (VE.attempt(function () { return track.isLocked(); }, false)) { throw new Error('Unlock V' + (shot.track + 1) + ' first.'); }
            if (!job.styles[key]) { job.styles[key] = VE.panel(VE.readEffects(shot.like, seq)); }
            VE.place(shot.item, track, shot.first, shot.length, at, true);
            for (l = 0; l < 2; l++) {
                for (t = 0; t < lists[l].numTracks; t++) {
                    for (i = lists[l][t].clips.numItems - 1; i >= 0; i--) {
                        var c = lists[l][t].clips[i];
                        if (VE.ticks(c.start) < at - VE.frame(seq) / 2) { break; }
                        if (l === 0 && t === shot.track && !made && VE.nodeId(c) === shot.node) { made = c; } else { VE.attempt(function () { c.remove(false, false); }, null); }
                    }
                }
            }
            if (!made) { throw new Error('Premiere did not put the other camera back.'); }
            if (Math.abs(VE.ticks(made.end) - VE.ticks(made.start) - shot.length) > VE.frame(seq) / 2 || Math.abs(VE.ticks(made.inPoint) - shot.first) > VE.frame(seq) / 2) {
                throw new Error('Premiere put the wrong piece of the other camera back.');
            }
            VE.writeEffects(made, job.styles[key], shot.track, function () { /* it is only the look */ });
            VE.moveTo(seq, made, shot.at);
            count++;
        }
        if (VE.starts(seq).split(',').length !== count || Number(seq.end) !== end) { throw new Error('Something else on the timeline moved.'); }
        return String(job.missing.length);
    },
    /*
     * Shows the upper and the lower camera in turn, changing at each of these times. The upper one is only switched off
     * where the lower one shows, never removed, so this can be done again after more cuts. skip: where the videos start
     * that are to be left alone. Returns the number of shots.
     */
    talkCameras: function (times, skip) {
        var seq = VE.talkSequence(), part = VE.part(seq, VE.talkJob.whole), blocks = VE.blocks(seq, VE.talkJob.join), shots = 0, leave = {}, i, c;
        for (i = 0; i < skip.length; i++) { leave['_' + skip[i]] = true; }
        for (var b = 0; b < blocks.length; b++) {
            var from = Math.max(blocks[b][0], part.from), to = Math.min(blocks[b][1], part.to);
            if (to <= from || leave['_' + from]) { continue; }
            var high = VE.secondCamera(seq, from, to);
            if (high === null) { continue; }
            var track = seq.videoTracks[high], edges = [from], top = true;
            for (i = 0; i < times.length; i++) { if (times[i] > from && times[i] < to) { edges.push(times[i]); } }
            edges.push(to);
            for (i = edges.length - 1; i >= 0; i--) {
                VE.movePlayhead(seq, edges[i]);
                VE.cutTrack(seq, true, high, edges[i]);
            }
            if (from > blocks[b][0]) {   // go on from the shot before this part
                var first = VE.clipAt(track, from), last = VE.clipAt(track, from - 1);
                top = !!last && !last.disabled;
                if (first && VE.isJump(seq, track, first)) { top = !top; }
            }
            for (c = track.clips.numItems - 1; c >= 0; c--) {
                var clip = track.clips[c], middle = (VE.ticks(clip.start) + VE.ticks(clip.end)) / 2;
                if (middle <= from || middle >= to) { continue; }
                for (i = 0; edges[i + 1] <= middle; i++) { /* find its shot */ }
                var off = (i % 2 === 0) !== top;
                if (!!clip.disabled !== off) { clip.disabled = off; }
                if (!!track.clips[c].disabled !== off) { throw new Error('Premiere did not switch the camera.'); }
            }
            shots += edges.length - 1;
        }
        if (!shots) { throw new Error('The second camera has to be on the track above the first, all the way along.'); }
        VE.movePlayhead(seq, part.from);
        return String(shots);
    },

    /* Which footage the talking comes from, and where it is used, in ticks. */
    talkFiles: function (whole) {
        var seq = VE.seq(), part = VE.part(seq, whole), found = VE.stretch(seq, part.from, part.to), out = [];
        for (var i = 0; i < found.clips.length; i++) {
            var c = found.clips[i];
            if (c.video || !found.talk[c.index]) { continue; }
            var path = VE.attempt(function () { return String(c.clip.projectItem.getMediaPath()); }, '');
            if (!path || VE.attempt(function () { return c.clip.getSpeed(); }, 1) !== 1) { continue; }
            out.push('{"path":' + VE.quote(path) + ',"start":' + VE.ticks(c.clip.start) + ',"end":' + VE.ticks(c.clip.end) + ',"in":' + VE.ticks(c.clip.inPoint) + '}');
        }
        return '[' + out.join(',') + ']';
    },

    /*
     * Gets a piece of the footage back, on every camera, and leaves it after the end of everything for talkArrange to
     * move into place. want: {path, from, to} in the footage. at: where to leave it. like: a time on the timeline
     * whose cameras, framing and effects to copy. The new clips get another label colour. Returns their length.
     */
    talkFetch: function (want, at, like) {
        var seq = VE.talkSequence(), job = VE.talkJob, clips = VE.stretch(seq, like, like + VE.frame(seq)).clips, length = want.to - want.from, own = null, i;
        for (i = 0; i < clips.length; i++) {
            var path = VE.attempt(function () { return String(clips[i].clip.projectItem.getMediaPath()); }, '');
            if (!clips[i].video && clips[i].together && path === want.path) { own = clips[i].clip; }
        }
        if (!own) { throw new Error('There is nothing to copy the look from.'); }
        job.fetched = true;
        // How far this piece is, in the footage, from the clip whose look it gets. The cameras run in step.
        var by = want.from - (VE.ticks(own.inPoint) + like - VE.ticks(own.start)), before = VE.starts(seq);
        for (i = 0; i < clips.length; i++) {
            if (!clips[i].together) { continue; }
            var c = clips[i], item = c.clip.projectItem, from = VE.ticks(c.clip.inPoint) + like - VE.ticks(c.clip.start) + by;
            if (from < 0) { throw new Error('The other camera was not running yet.'); }
            var track = (c.video ? seq.videoTracks : seq.audioTracks)[c.index];
            // The picture may already have brought this sound along.
            if (!VE.startingAt(seq, track, at)) { VE.place(item, track, from, length, at); }
        }
        // Keep one clip on each track they came from, and nothing else.
        var wanted = {};
        for (i = 0; i < clips.length; i++) { if (clips[i].together) { wanted[(clips[i].video ? 'V' : 'A') + clips[i].index] = clips[i]; } }
        var lists = [seq.videoTracks, seq.audioTracks];
        for (var l = 0; l < 2; l++) {
            for (var t = 0; t < lists[l].numTracks; t++) {
                var key = (l ? 'A' : 'V') + t;
                for (var n = lists[l][t].clips.numItems - 1; n >= 0; n--) {
                    var made = lists[l][t].clips[n];
                    if (VE.ticks(made.start) < at) { break; }
                    var old = wanted[key];
                    if (!old || VE.nodeId(made) !== VE.nodeId(old.clip)) { made.remove(false, false); continue; }
                    var first = VE.ticks(old.clip.inPoint) + like - VE.ticks(old.clip.start) + by;
                    if (Math.abs(VE.ticks(made.start) - at) > VE.frame(seq) / 2 || Math.abs(VE.ticks(made.end) - at - length) > VE.frame(seq) ||
                        Math.abs(VE.ticks(made.inPoint) - first) > VE.frame(seq)) { throw new Error('Premiere put the wrong piece there.'); }
                    VE.writeEffects(made, VE.panel(VE.readEffects(old.clip, seq)), l ? null : t, function () { /* it is only the look */ });
                    if (old.clip.disabled) { made.disabled = true; }
                    wanted[key] = null;
                }
            }
        }
        for (var k in wanted) { if (wanted[k]) { throw new Error('Premiere did not give me every camera.'); } }
        if (VE.starts(seq) !== before) { throw new Error('Something else on the timeline moved.'); }
        return String(length);
    },

    /* Takes away what a talkFetch that failed left behind. */
    talkForget: function (at) {
        var seq = VE.talkSequence(), lists = [seq.videoTracks, seq.audioTracks];
        for (var l = 0; l < 2; l++) {
            for (var t = 0; t < lists[l].numTracks; t++) {
                for (var n = lists[l][t].clips.numItems - 1; n >= 0; n--) {
                    if (VE.ticks(lists[l][t].clips[n].start) >= at) { VE.attempt(function () { lists[l][t].clips[n].remove(false, false); }, null); }
                }
            }
        }
        return '';
    },

    /*
     * Puts one video in another order. pieces: [from, to] where each is now, in the order wanted; together they are all
     * of the video, and anything fetched. Later videos move along if it gets longer than the space it has.
     */
    talkArrange: function (pieces) {
        var seq = VE.talkSequence(), block = VE.talkJob.blocks[VE.blockAt(VE.talkJob.blocks, pieces)], i, l, t, n;
        var half = VE.frame(seq) / 2, total = 0, lists = [seq.videoTracks, seq.audioTracks], far = 0;
        for (i = 0; i < pieces.length; i++) { pieces[i] = { from: pieces[i][0], to: pieces[i][1], at: block[0] + total }; total += pieces[i].to - pieces[i].from; }
        // Cut where they come apart.
        var edges = [];
        for (i = 0; i < pieces.length; i++) { if (pieces[i].from > block[0] && pieces[i].from < block[1]) { edges.push(pieces[i].from); } }
        for (i = 0; i < edges.length; i++) {
            VE.movePlayhead(seq, edges[i]);
            var here = VE.stretch(seq, block[0], block[1]).clips;
            for (n = 0; n < here.length; n++) {
                if (here[n].together && VE.ticks(here[n].clip.start) < edges[i] && edges[i] < VE.ticks(here[n].clip.end)) { VE.cutTrack(seq, here[n].video, here[n].index, edges[i]); }
            }
        }
        // What moves: everything in a piece, and later videos if there is no room.
        var next = null, all = [], end = 0;
        for (i = 0; i < VE.talkJob.blocks.length; i++) { if (VE.talkJob.blocks[i][0] > block[0] && next === null) { next = VE.talkJob.blocks[i][0]; } }
        var push = next === null ? 0 : Math.max(0, block[0] + total - next);
        for (l = 0; l < 2; l++) {
            for (t = 0; t < lists[l].numTracks; t++) {
                for (n = 0; n < lists[l][t].clips.numItems; n++) {
                    var clip = lists[l][t].clips[n], start = VE.ticks(clip.start), stop = VE.ticks(clip.end), target = null;
                    end = Math.max(end, stop);
                    for (i = 0; i < pieces.length; i++) {
                        if (start >= pieces[i].from - half && stop <= pieces[i].to + half) { target = pieces[i].at + start - pieces[i].from; }
                    }
                    if (target === null && push && next !== null && start >= next - half) { target = start + push; }
                    if (target !== null && Math.abs(target - start) > half) { all.push({ list: l, track: t, start: start, target: target, length: stop - start }); }
                }
            }
        }
        far = end + 254016000000;
        for (i = 0; i < all.length; i++) {
            if (VE.attempt(function () { return lists[all[i].list][all[i].track].isLocked(); }, false)) { throw new Error('Unlock ' + (all[i].list ? 'A' : 'V') + (all[i].track + 1) + ' first, or it would lose sync.'); }
        }
        // Out of the way first, last one first, then each to its place.
        all.sort(function (a, b) { return b.start - a.start; });
        for (i = 0; i < all.length; i++) { VE.moveFrom(seq, lists[all[i].list][all[i].track], all[i].start, all[i].start + far); }
        all.sort(function (a, b) { return a.target - b.target; });
        for (i = 0; i < all.length; i++) {
            if (VE.overlaps(lists[all[i].list][all[i].track], all[i].target, all[i].target + all[i].length, far)) { throw new Error('There is something in the way on ' + (all[i].list ? 'A' : 'V') + (all[i].track + 1) + '.'); }
            VE.moveFrom(seq, lists[all[i].list][all[i].track], all[i].start + far, all[i].target);
        }
        for (i = 0; i < all.length; i++) {
            if (!VE.startingAt(seq, lists[all[i].list][all[i].track], all[i].target)) { throw new Error('Premiere did not move a clip where it should go.'); }
        }
        if (!VE.talkJob.whole) { seq.setOutPoint((VE.talkJob.part.to + block[0] + total - block[1]) / 254016000000); }
        VE.movePlayhead(seq, block[0]);
        return '';
    },

    /* Coloured markers over the timeline: {at, length, name, note, colour}. Replaces the ones from an earlier check. */
    talkMarkers: function (list) {
        var seq = VE.seq(), old = seq.markers.getFirstMarker(), gone = [];
        while (old) {
            if (/^Script: /.test(String(old.name))) { gone.push(old); }
            old = seq.markers.getNextMarker(old);
        }
        for (var g = 0; g < gone.length; g++) { seq.markers.deleteMarker(gone[g]); }
        for (var i = 0; i < list.length; i++) {
            var m = seq.markers.createMarker(list[i].at / 254016000000);
            m.name = 'Script: ' + list[i].name;
            m.comments = list[i].note;
            if (list[i].length) { VE.attempt(function () { m.end = (list[i].at + list[i].length) / 254016000000; }, null); }
            VE.attempt(function () { m.setColorByIndex(list[i].colour); }, null);
        }
        return '';
    },

    goToSeconds: function (at) {
        VE.movePlayhead(VE.seq(), at * 254016000000);
        return '';
    },

    /* Everything since talkBegin can now be undone together. Returns what to add to the message. */
    talkEnd: function () {
        var seq = VE.talkSequence(), lost = VE.talkJob.fades - VE.countFades(seq);
        VE.talkJob.after = VE.shape(seq);
        VE.lastEdit = null;
        return lost > 0 ? ' ' + lost + (lost === 1 ? ' transition was' : ' transitions were') + ' lost.' : '';
    },

    /* Takes the last cutting back. */
    talkUndo: function () {
        var job = VE.talkJob;
        if (!job) { throw new Error('There is nothing to undo.'); }
        var seq = VE.talkSequence(), copy = 'Use the copy called "' + job.copy + '" in your project.';
        if (VE.shape(seq) !== (job.after || job.last)) { throw new Error('You have changed the video since. ' + copy); }
        for (var i = VE.undoIndex() - job.from; i > 0 && VE.shape(seq) !== job.shape; i--) { qe.project.undo(); }
        if (VE.shape(seq) !== job.shape) {
            // Premiere forgets older steps. Never leave it half undone, with holes in it: the safety copy takes its place.
            var spare = null;
            for (var n = 0; n < app.project.sequences.numSequences; n++) { if (app.project.sequences[n].sequenceID === job.copyId) { spare = app.project.sequences[n]; } }
            if (!spare) { throw new Error('Premiere could not undo all of it, and the copy called "' + job.copy + '" is gone.'); }
            seq.name = job.name + ' (half undone)';
            spare.name = job.name;
            app.project.openSequence(job.copyId);
            VE.undone = job.copyId;
            VE.talkJob = null;
            VE.lastEdit = null;
            return 'Back to how it was. Premiere could not undo that many steps, so this is the safety copy. You can delete "' + job.name + ' (half undone)"';
        }
        VE.setStates(seq, job.states);
        VE.undone = job.copyId;
        if (!job.whole) { seq.setOutPoint(job.part.to / 254016000000); }
        VE.talkJob = null;
        VE.lastEdit = null;
        return 'Back to how it was';
    },

    /* What the clips look like, for the panel to keep: a list of effects for each clip, in order. */
    readLook: function (from, to) {
        var seq = VE.seq(), clips = VE.lookClips(seq, from, to), out = [], sounds = [];
        if (clips.length > 50) { throw new Error('That is too many clips for one look. Select 50 or fewer.'); }
        for (var i = 0; i < clips.length; i++) { out.push(VE.readEffects(clips[i].clip, seq)); }
        var under = VE.soundsUnder(seq, clips, from, to), start = VE.ticks(clips[0].clip.start);
        for (var n = 0; n < under.length; n++) {
            var path = VE.attempt(function () { return String(under[n].projectItem.getMediaPath()); }, '');
            // Placing a video file's sound would bring its picture along.
            if (!/\.(wav|mp3|m4a|aac|aif|aiff|flac|ogg|wma)$/i.test(path)) {
                throw new Error('I can only keep sounds that are sound files, and ' + under[n].name + ' is not one. Deselect it and say it again.');
            }
            sounds.push('{"path":' + VE.quote(path) + ',"at":' + (VE.ticks(under[n].start) - start) + ',"from":' + VE.ticks(under[n].inPoint) +
                ',"length":' + (VE.ticks(under[n].end) - VE.ticks(under[n].start)) + ',"effects":' + VE.readEffects(under[n], seq) + '}');
        }
        return '{"clips":[' + out.join(',') + '],"sounds":[' + sounds.join(',') + ']}';
    },

    /* The first clip gets the look of the first saved one and so on, starting again when they run out. */
    pasteLook: function (look, from, to) {
        var seq = VE.seq(), clips = VE.lookClips(seq, from, to), missed = {}, names = [];
        function miss(name) { if (!missed[name]) { missed[name] = true; names.push(name); } }
        // Before anything is placed, as that can change what is selected.
        for (var i = 0; i < clips.length; i++) {
            VE.writeEffects(clips[i].clip, look.clips[i % look.clips.length], clips[i].index, miss);
        }
        for (var n = 0; n < look.sounds.length; n++) {
            var sound = look.sounds[n], placed = VE.placeSound(seq, sound, VE.ticks(clips[0].clip.start) + sound.at);
            if (placed) { VE.writeEffects(placed, sound.effects, null, miss); } else { miss('the sound ' + sound.path.replace(/^.*[\\\/]/, '')); }
        }
        return 'Pasted on ' + clips.length + (clips.length === 1 ? ' clip' : ' clips') +
            (names.length ? ', but not all of this came across: ' + names.slice(0, 4).join(', ') : '');
    },

    /*
     * The timeline as JSON for the sentence planner: at is the playhead to report. Only clips within
     * two minutes of it, nearest first, so a wedding-length timeline stays small.
     */
    describe: function (at) {
        var seq = VE.seq(), near = [], lists = [seq.videoTracks, seq.audioTracks];
        for (var l = 0; l < 2; l++) {
            for (var t = 0; t < lists[l].numTracks; t++) {
                var clips = lists[l][t].clips;
                for (var i = 0; i < clips.numItems; i++) {
                    var start = VE.ticks(clips[i].start), end = VE.ticks(clips[i].end);
                    var away = start > at ? start - at : (end < at ? at - end : 0);
                    if (away <= 120 * 254016000000) {
                        near.push({ clip: clips[i], track: (l ? 'A' : 'V') + (t + 1), video: l === 0, start: start, end: end, away: away });
                    }
                }
            }
        }
        near.sort(function (a, b) { return a.away - b.away; });
        var parts = [];
        for (var n = 0; n < near.length && n < 80; n++) {
            var c = near[n];
            var text = '{"track":"' + c.track + '","name":' + VE.quote(String(c.clip.name || '').slice(0, 60)) +
                ',"start":' + VE.seconds(c.start) + ',"end":' + VE.seconds(c.end);
            if (VE.attempt(function () { return c.clip.isSelected(); }, false)) { text += ',"selected":true'; }
            if (c.video) {
                var pos = VE.attempt(function () { return VE.motion(c.clip, VE.POSITION).getValue(); }, null);
                var scale = VE.attempt(function () { return VE.motion(c.clip, VE.SCALE).getValue(); }, null);
                if (pos) { text += ',"x":' + Math.round(pos[0] * 1000) / 10 + ',"y":' + Math.round(pos[1] * 1000) / 10; }
                if (scale !== null) { text += ',"scale":' + Math.round(scale * 10) / 10; }
            }
            parts.push(text + '}');
        }
        return '{"playhead":' + VE.seconds(at) + ',"end":' + VE.seconds(Number(seq.end)) +
            ',"frames_per_second":' + Math.round(254016000000 / VE.frame(seq) * 1000) / 1000 +
            ',"clips_shown":' + parts.length + ',"clips_nearby":' + near.length + ',"clips":[' + parts.join(',') + ']}';
    },

    /* Saves the frame at the playhead as a jpeg. */
    frame: function (path) {
        var q = qe.project.getActiveSequence();
        q.exportFrameJPEG(q.CTI.timecode, path);
        return '';
    },

    /* Everything between begin and finish is undone together. */
    begin: function () {
        VE.sentenceStart = VE.undoIndex();
        return '';
    },

    finish: function () {
        var now = VE.undoIndex();
        if (VE.sentenceStart !== null && now !== null && now > VE.sentenceStart) {
            VE.lastEdit = { from: VE.sentenceStart, to: now };
        }
        return '';
    },

    /* Selects the clip at a time and/or on a track (like "V2"), so the next command works on it. */
    focus: function (at, trackName) {
        var seq = VE.seq();
        if (at !== null) { VE.movePlayhead(seq, at); }
        if (trackName === null) {
            VE.commands.deselect();
            return VE.commands.selectClip();
        }
        var audio = trackName.charAt(0) === 'A';
        var track = (audio ? seq.audioTracks : seq.videoTracks)[Number(trackName.slice(1)) - 1];
        var clip = track ? VE.clipAt(track, VE.playhead(seq)) : null;
        if (!clip) { throw new Error('There is no clip on ' + trackName + ' there.'); }
        VE.commands.deselect();
        clip.setSelected(true, true);
        var sound = audio ? [] : VE.soundOf(seq, clip);
        for (var i = 0; i < sound.length; i++) { sound[i].clip.setSelected(true, true); }
        return 'Selected';
    },

    deselect: function () {
        var old = VE.selected(VE.seq());
        for (var i = 0; i < old.length; i++) { old[i].clip.setSelected(false, false); }
        return 'Deselected';
    },

    goToTicks: function (at) {
        VE.movePlayhead(VE.seq(), at);
        return 'Moved the playhead';
    },

    setPosition: function (x, y) {
        var clips = VE.pictures(VE.seq());
        for (var i = 0; i < clips.length; i++) { VE.setPosition(clips[i], x, y); }
        return 'Moved';
    },

    setScale: function (percent) {
        var clips = VE.pictures(VE.seq());
        for (var i = 0; i < clips.length; i++) { VE.motion(clips[i], VE.SCALE).setValue(percent, true); }
        return 'Scaled';
    },

    setOpacity: function (percent) {
        var clips = VE.pictures(VE.seq());
        for (var i = 0; i < clips.length; i++) {
            var c = VE.component(clips[i], 'AE.ADBE Opacity', 'Opacity');
            if (!c) { throw new Error('That clip has no opacity setting.'); }
            var p = c.properties[0];
            if (VE.attempt(function () { return p.isTimeVarying(); }, false)) {
                throw new Error('That clip has opacity keyframes, so I left it alone.');
            }
            p.setValue(percent, true);
        }
        return 'Opacity set';
    },

    /* Playhead in ticks; the panel reads it twice to tell whether the video is playing. */
    position: function () { return String(VE.playhead(VE.seq())); },

    /* at is a tick position, or null for the playhead. */
    splitMoveUp: function (at, amount) {
        var seq = VE.seq();
        var t = VE.commands.arrive(seq, at);
        // Check first, so a clip that can't be moved isn't cut either.
        VE.motion(VE.pick(seq, t).clip, VE.POSITION);
        VE.shift(VE.cutPicked(seq, t).clip, 0, -amount);
        return 'Split and moved up';
    },

    splitMoveBack: function (at, amount) {
        var seq = VE.seq();
        var t = VE.commands.arrive(seq, at);
        VE.motion(VE.pick(seq, t).clip, VE.POSITION);
        var piece = VE.cutPicked(seq, t);
        var now = VE.motion(piece.clip, VE.POSITION).getValue();
        // Go back to how the previous differently placed piece of the same shot was framed.
        var target = null, best = -1, id = VE.nodeId(piece.clip);
        for (var i = 0; i < piece.track.clips.numItems; i++) {
            var c = piece.track.clips[i];
            var start = VE.ticks(c.start);
            if (start >= t || start <= best || id === null || VE.nodeId(c) !== id) { continue; }
            var v = VE.attempt(function () { return VE.motion(c, VE.POSITION).getValue(); }, null);
            if (v && !(VE.near(v[0], now[0]) && VE.near(v[1], now[1]))) { target = v; best = start; }
        }
        if (!target) { target = [now[0], now[1] + amount]; }
        VE.setPosition(piece.clip, target[0], target[1]);
        return 'Split and moved back';
    },

    split: function (at, everything) {
        var seq = VE.seq();
        var t = VE.commands.arrive(seq, at);
        var cuts = 0;
        if (everything) {
            var lists = [seq.videoTracks, seq.audioTracks];
            for (var l = 0; l < 2; l++) {
                var all = VE.tracks(lists[l]);
                for (var i = 0; i < all.length; i++) {
                    if (!all[i].locked && VE.cutTrack(seq, l === 0, i, t)) { cuts++; }
                }
            }
            if (!cuts) { throw new Error('Nothing to cut there.'); }
            return 'Split all tracks';
        }
        if (VE.ticks(VE.pick(seq, t).clip.start) === t) { throw new Error('There is already a cut there.'); }
        VE.cutPicked(seq, t);
        return 'Split';
    },

    arrive: function (seq, at) {
        var t = VE.snap(seq, at === null ? VE.playhead(seq) : at);
        VE.movePlayhead(seq, t);
        return t;
    },

    moveBy: function (dx, dy) {
        var clips = VE.pictures(VE.seq());
        for (var i = 0; i < clips.length; i++) { VE.shift(clips[i], dx, dy); }
        return 'Moved';
    },

    centre: function () {
        var clips = VE.pictures(VE.seq());
        for (var i = 0; i < clips.length; i++) { VE.setPosition(clips[i], 0.5, 0.5); }
        return 'Centred';
    },

    scaleBy: function (factor) {
        var clips = VE.pictures(VE.seq());
        for (var i = 0; i < clips.length; i++) {
            var p = VE.motion(clips[i], VE.SCALE);
            p.setValue(p.getValue() * factor, true);
        }
        return factor > 1 ? 'Scaled up' : 'Scaled down';
    },

    deleteClip: function () {
        var items = VE.selectedOrCurrent(VE.seq());
        for (var i = 0; i < items.length; i++) { items[i].clip.remove(false, false); }
        return 'Deleted';
    },

    selectClip: function () {
        var seq = VE.seq();
        var hit = VE.pick(seq, VE.playhead(seq));
        var sound = VE.soundOf(seq, hit.clip);
        VE.commands.deselect();
        hit.clip.setSelected(true, true);
        for (var j = 0; j < sound.length; j++) { sound[j].clip.setSelected(true, true); }
        return 'Selected';
    },

    /* Makes sure something is selected before a shortcut that needs a selection. */
    selectForKeys: function () {
        if (!VE.selected(VE.seq()).length) { VE.commands.selectClip(); }
        return 'Selected';
    },

    undo: function () {
        var steps = 1, now = VE.undoIndex();
        if (VE.talkJob && VE.talkJob.after === VE.attempt(function () { return VE.shape(VE.seq()); }, '')) { return VE.commands.talkUndo(); }
        if (VE.lastEdit && now === VE.lastEdit.to) { steps = VE.lastEdit.to - VE.lastEdit.from; }
        VE.lastEdit = null;
        for (var i = 0; i < steps; i++) { qe.project.undo(); }
        return 'Undone';
    },

    redo: function () {
        qe.project.redo();
        return 'Redone';
    },

    play: function () {
        VE.seq();
        qe.startPlayback();
        return 'Playing';
    },

    pause: function () {
        VE.seq();
        qe.stopPlayback();
        return 'Paused';
    },

    goTo: function (where) {
        var seq = VE.seq();
        VE.movePlayhead(seq, where === 'start' ? 0 : Number(seq.end));
        return where === 'start' ? 'At the start' : 'At the end';
    },

    goToCut: function (direction) {
        var seq = VE.seq();
        var now = VE.playhead(seq), best = null;
        for (var t = 0; t < seq.videoTracks.numTracks; t++) {
            var clips = seq.videoTracks[t].clips;
            for (var i = 0; i < clips.numItems; i++) {
                var edges = [VE.ticks(clips[i].start), VE.ticks(clips[i].end)];
                for (var e = 0; e < 2; e++) {
                    var gap = (edges[e] - now) * direction;
                    if (gap > 0 && (best === null || gap < (best - now) * direction)) { best = edges[e]; }
                }
            }
        }
        if (best === null) { throw new Error('No more cuts that way.'); }
        VE.movePlayhead(seq, best);
        return direction > 0 ? 'Next cut' : 'Previous cut';
    },

    stepFrames: function (n) {
        var seq = VE.seq();
        VE.movePlayhead(seq, VE.playhead(seq) + n * VE.frame(seq));
        return n > 0 ? 'Next frame' : 'Previous frame';
    },

    jump: function (seconds) {
        var seq = VE.seq();
        VE.movePlayhead(seq, VE.playhead(seq) + seconds * 254016000000);
        return (seconds > 0 ? 'Forward ' : 'Back ') + Math.abs(seconds) + 's';
    },

    /* Level is stored so that 1.0 means +15 dB, the most Premiere allows. */
    volumeBy: function (dB) {
        var clips = VE.sounds(VE.seq());
        for (var i = 0; i < clips.length; i++) {
            var c = VE.component(clips[i], 'internalVolume', 'Volume');
            var p = null;
            for (var k = 0; c && k < c.properties.numItems; k++) {
                if (c.properties[k].displayName === 'Level') { p = c.properties[k]; }
            }
            if (!p) { throw new Error('I could not find the volume on that clip.'); }
            if (VE.attempt(function () { return p.isTimeVarying(); }, false)) {
                throw new Error('That clip has volume keyframes, so I left it alone.');
            }
            p.setValue(Math.min(1, p.getValue() * Math.pow(10, dB / 20)), true);
        }
        return dB > 0 ? 'Louder' : 'Quieter';
    },

    muteClip: function (off) {
        var clips = VE.sounds(VE.seq());
        for (var i = 0; i < clips.length; i++) {
            clips[i].disabled = off;
            if (!!clips[i].disabled !== off) { throw new Error('Premiere did not change the clip.'); }
        }
        return off ? 'Muted' : 'Unmuted';
    },

    addMarker: function (at, name) {
        var seq = VE.seq();
        var t = VE.snap(seq, at === null ? VE.playhead(seq) : at);
        var marker = seq.markers.createMarker(t / 254016000000);
        if (name) { marker.name = name; }
        return 'Marker added';
    },

    save: function () {
        app.project.save();
        return 'Saved';
    }
};
