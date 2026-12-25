-- Shared by the menu items: the file the listening helper is writing to, or false when not listening.
_G.eyeconVoiceSession = false

-- Puts the floating button on the screen with the microphone off.
local Session = require 'Session'
Session.start(true)
