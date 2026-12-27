/*
 * What you can say, and what each phrase does.
 *   jsx: function in jsx/voice.jsx   args: its arguments ('$amount' = the "move up by" setting)
 *   at:  true if it acts at the playhead, so the playhead is taken from when you started speaking
 *   helper: true if the listening helper deals with it, so it never gets here
 *   talk: a job from the TikTok part of the panel
 *   keys: a default Premiere shortcut, for things Premiere has no script call for
 */
(function (root) {
  'use strict';

  var NUMBERS = [['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7],
    ['eight', 8], ['nine', 9], ['ten', 10], ['fifteen', 15], ['twenty', 20], ['thirty', 30]];

  var GROUPS = [
    { title: 'Talking videos', tiktok: true, commands: [
      { say: ['do both', 'cut and switch', 'cut the video'], talk: 'both' },
      { say: ['cut the pauses', 'remove the pauses', 'remove the gaps'], talk: 'pauses' },
      { say: ['switch cameras', 'switch the cameras'], talk: 'cameras' },
      { say: ['check the script', 'check against the script'], talk: 'check' }
    ] },
    { title: 'Framing', commands: [
      { say: ['split here move up', 'split and move up', 'cut here move up'], jsx: 'splitMoveUp', args: ['$amount'], at: true },
      { say: ['split here move back', 'split and move back', 'cut here move back'], jsx: 'splitMoveBack', args: ['$amount'], at: true },
      { say: ['move up'], jsx: 'moveBy', args: [0, -0.05] },
      { say: ['move down'], jsx: 'moveBy', args: [0, 0.05] },
      { say: ['move left'], jsx: 'moveBy', args: [-0.05, 0] },
      { say: ['move right'], jsx: 'moveBy', args: [0.05, 0] },
      { say: ['scale up', 'make it bigger'], jsx: 'scaleBy', args: [1.1] },
      { say: ['scale down', 'make it smaller'], jsx: 'scaleBy', args: [1 / 1.1] },
      { say: ['centre the clip', 'reset position'], jsx: 'centre', args: [] }
    ] },
    { title: 'Cutting', commands: [
      { say: ['split here', 'cut here'], jsx: 'split', args: [false], at: true },
      { say: ['split all tracks', 'cut all tracks'], jsx: 'split', args: [true], at: true },
      { say: ['delete clip', 'delete this clip'], jsx: 'deleteClip', args: [] },
      { say: ['ripple delete'], jsx: 'selectForKeys', args: [], keys: 'shift+delete' },
      { say: ['trim the start'], keys: 'q' },
      { say: ['trim the end'], keys: 'w' },
      { say: ['undo that', 'undo'], jsx: 'undo', args: [] },
      { say: ['redo that', 'redo'], jsx: 'redo', args: [] }
    ] },
    { title: 'Playback', commands: [
      { say: ['play video', 'start playing'], jsx: 'play', args: [] },
      { say: ['pause video', 'stop playing'], jsx: 'pause', args: [] },
      { say: ['go to the start'], jsx: 'goTo', args: ['start'] },
      { say: ['go to the end'], jsx: 'goTo', args: ['end'] },
      { say: ['next cut'], jsx: 'goToCut', args: [1] },
      { say: ['previous cut', 'last cut'], jsx: 'goToCut', args: [-1] },
      { say: ['next frame'], jsx: 'stepFrames', args: [1] },
      { say: ['previous frame'], jsx: 'stepFrames', args: [-1] },
      { show: 'back five seconds', say: seconds('back'), jsx: 'jump', args: ['$seconds'], sign: -1 },
      { show: 'forward five seconds', say: seconds('forward'), jsx: 'jump', args: ['$seconds'], sign: 1 }
    ] },
    { title: 'Transitions and sound', commands: [
      { say: ['add cross dissolve', 'add transition'], keys: 'ctrl+d' },
      { say: ['add audio fade'], keys: 'ctrl+shift+d' },
      { say: ['volume up', 'louder'], jsx: 'volumeBy', args: [3] },
      { say: ['volume down', 'quieter'], jsx: 'volumeBy', args: [-3] },
      { say: ['mute clip'], jsx: 'muteClip', args: [true] },
      { say: ['unmute clip'], jsx: 'muteClip', args: [false] }
    ] },
    { title: 'Timeline', commands: [
      { say: ['select clip', 'select this clip'], jsx: 'selectClip', args: [] },
      { say: ['select all'], keys: 'ctrl+a' },
      { say: ['deselect all', 'select nothing'], keys: 'ctrl+shift+a' },
      { say: ['copy that'], keys: 'ctrl+c' },
      { say: ['paste that'], keys: 'ctrl+v' },
      { say: ['zoom in'], keys: '=' },
      { say: ['zoom out'], keys: '-' },
      { say: ['show whole timeline'], keys: '\\' },
      { say: ['toggle snapping'], keys: 's' },
      { say: ['add marker'], jsx: 'addMarker', args: [], at: true },
      { say: ['set in point', 'mark in'], keys: 'i' },
      { say: ['set out point', 'mark out'], keys: 'o' },
      { say: ['clear in and out'], keys: 'ctrl+shift+x' },
      { say: ['add text'], keys: 'ctrl+t' },
      { say: ['change speed'], keys: 'ctrl+r' },
      { say: ['render preview'], keys: 'enter' },
      { say: ['save project'], jsx: 'save', args: [] },
      { say: ['open export'], keys: 'ctrl+m' }
    ] },
    { title: 'Microphone', commands: [
      { say: ['stop listening'], helper: true }   // the listening helper does this itself
    ] }
  ];

  function seconds(word) {
    return NUMBERS.map(function (n) { return word + ' ' + n[0] + (n[1] === 1 ? ' second' : ' seconds'); });
  }

  function secondsIn(phrase) {
    for (var i = 0; i < NUMBERS.length; i++) {
      if (phrase.split(' ')[1] === NUMBERS[i][0]) { return NUMBERS[i][1]; }
    }
    return 0;
  }

  var WAKE = 'premiere';
  var byPhrase = {};
  GROUPS.forEach(function (g) {
    g.commands.forEach(function (c) {
      c.say.forEach(function (p) { byPhrase[p] = c; });
    });
  });

  /* The phrases the recogniser listens for. */
  function phrases(needWake) {
    var plain = Object.keys(byPhrase);
    var woken = plain.map(function (p) { return WAKE + ' ' + p; });
    return needWake ? woken : plain.concat(woken);
  }

  /* Turns a heard phrase into {phrase, command, args}, or null. */
  function resolve(heard, amount) {
    var phrase = String(heard).toLowerCase().trim();
    if (phrase.indexOf(WAKE + ' ') === 0) { phrase = phrase.slice(WAKE.length + 1); }
    if (!Object.prototype.hasOwnProperty.call(byPhrase, phrase)) { return null; }
    var c = byPhrase[phrase];
    var args = (c.args || []).map(function (a) {
      if (a === '$amount') { return amount; }
      if (a === '$seconds') { return c.sign * secondsIn(phrase); }
      return a;
    });
    return { phrase: phrase, command: c, args: args };
  }

  var api = { GROUPS: GROUPS, phrases: phrases, resolve: resolve };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  root.VoiceCommands = api;
}(typeof window !== 'undefined' ? window : globalThis));
