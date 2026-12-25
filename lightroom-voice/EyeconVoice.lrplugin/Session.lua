-- Starts the listening helper, which writes what it hears to a file, and acts on each new line.
-- Deleting the file is what tells the helper to stop; it also stops when Lightroom closes.
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'
local Cull = require 'Cull'
local Editor = require 'Editor'
local Voice = require 'Voice'

local Session = {}

local function handle(line)
    local problem = line:match('"type":"error","message":"([^"]*)"')
    if problem then
        Session.stop()
        LrDialogs.message('Voice control stopped', problem, 'warning')
        return
    end
    local verdicts, trouble = line:match('"type":"culled","verdicts":"([^"]*)"'), line:match('"type":"cullProblem","message":"([^"]*)"')
    if verdicts or trouble then Cull.reply(verdicts, trouble) return end
    local changes, stuck = line:match('"type":"each","text":"([^"]*)"'), line:match('"type":"eachProblem","message":"([^"]*)"')
    if changes or stuck then Editor.reply(changes, stuck) return end
    local act, phrase = Voice.act, line:match('"type":"heard","text":"([^"]*)"')
    if line:find('"type":"look"', 1, true) then act, phrase = Editor.look, ''
    elseif line:find('"type":"step"', 1, true) then act, phrase = Editor.run, line:match('"text":"([^"]*)"') end
    if not phrase then return end
    if phrase == 'stop editing' then act = Editor.stop end
    -- LrTasks.pcall, because plain pcall can't be used around calls that wait for Lightroom.
    local ok, result = LrTasks.pcall(act, phrase)
    if ok then
        if result then LrDialogs.showBezel(result, 1) end
    else
        LrDialogs.showBezel(type(result) == 'table' and result.message or 'That did not work: ' .. tostring(result), 3)
    end
end

-- Reads complete new lines after position; returns the new position.
function Session.readNew(path, position)
    local file = io.open(path, 'rb')
    if not file then return position, {} end
    file:seek('set', position)
    local text = file:read('*a') or ''
    file:close()
    local lines, used = {}, 0
    for line, stop in text:gmatch('([^\n]*)\n()') do
        lines[#lines + 1] = (line:gsub('\r$', ''))
        used = stop - 1
    end
    return position + used, lines
end

-- paused: show the button but leave the microphone off until it is clicked.
function Session.start(paused)
    local folder = LrPathUtils.getStandardFilePath('temp')
    local path = LrPathUtils.child(folder, 'eyecon-lightroom-voice-' .. os.time() .. '.txt')
    local file = io.open(path, 'wb')
    if not file then
        LrDialogs.message('Voice control could not start', 'It could not write to ' .. folder, 'critical')
        return
    end
    file:close()
    _G.eyeconVoiceSession = path
    Cull.requestFile = path .. '.cull'
    Editor.requestFile = path
    -- The helper presses what it finds in this file, then deletes it.
    Voice.pressKeys = function(keys)
        local request = io.open(path .. '.keys', 'wb')
        if request then request:write(keys) request:close() end
    end

    LrTasks.startAsyncTask(function()
        -- cmd removes the outermost quotes; "start" returns at once and leaves the helper running.
        LrTasks.execute('"start "" /min powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'
            .. LrPathUtils.child(_PLUGIN.path, 'listen.ps1') .. '" -PhraseFile "'
            .. LrPathUtils.child(_PLUGIN.path, 'phrases.txt') .. '" -OutFile "' .. path .. '" -App Lightroom' .. (paused and ' -Paused' or '') .. '"')
        local position, lines = 0, nil
        local shownMode
        local waited, heardFromHelper = 0, false
        while _G.eyeconVoiceSession == path do
            position, lines = Session.readNew(path, position)
            for _, line in ipairs(lines) do
                heardFromHelper = true
                if _G.eyeconVoiceSession == path then handle(line) end
            end
            LrTasks.pcall(Voice.track)
            -- The helper shows this on the floating button, then deletes the file.
            if Voice.mode() ~= shownMode then
                local mode = io.open(path .. '.mode', 'wb')
                if mode then
                    shownMode = Voice.mode()
                    mode:write(shownMode)
                    mode:close()
                end
            end
            LrTasks.sleep(0.05)
            waited = waited + 0.05
            if not heardFromHelper and waited > 60 then
                Session.stop()
                LrDialogs.message('Voice control could not start', 'The listening helper did not answer. Run the installer again.', 'critical')
            end
        end
    end)
end

function Session.stop()
    local path = _G.eyeconVoiceSession
    _G.eyeconVoiceSession = false
    if path then LrFileUtils.delete(path) end
end

return Session
