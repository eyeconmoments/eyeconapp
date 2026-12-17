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
