/*
 * Voice Editor - the Premiere side (ES3: ExtendScript has no JSON, let or const).
 * The panel calls VE.run('name', args...), which returns "ok|message" or "error|message".
 */
var VE = {};

VE.sentenceStart = null;
VE.lastEdit = null;   // where our last edit sits in the undo history, so "undo" takes it back in one go
VE.MUST_BE_OPEN = 'Open a sequence in the timeline first.';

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
        return 'ok|' + message;
    } catch (e) {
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

VE.commands = {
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
