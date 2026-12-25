local Session = require 'Session'
if _G.eyeconVoiceSession then Session.stop() else Session.start() end
