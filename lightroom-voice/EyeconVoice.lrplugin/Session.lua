-- Starts the listening helper, which writes what it hears to a file, and acts on each new line.
-- Deleting the file is what tells the helper to stop; it also stops when Lightroom closes.
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'
local Voice = require 'Voice'

local Session = {}
local MIN_CONFIDENCE = 0.6

local function handle(line)
    local problem = line:match('"type":"error","message":"([^"]*)"')
    if problem then
        Session.stop()
        LrDialogs.message('Voice control stopped', problem, 'warning')
        return
    end
    if line:find('"type":"ready"', 1, true) then
        LrDialogs.showBezel('Listening', 2)
        return
    end
    local phrase, confidence = line:match('"type":"heard","text":"([^"]*)","confidence":([%d%.]+)')
    if not phrase then return end
    if tonumber(confidence) < MIN_CONFIDENCE then return end
    if phrase == 'stop listening' then
        Session.stop()
        return
    end
    -- LrTasks.pcall, because plain pcall can't be used around calls that wait for Lightroom.
    local ok, result = LrTasks.pcall(Voice.act, phrase)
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

function Session.start()
    local folder = LrPathUtils.getStandardFilePath('temp')
    local path = LrPathUtils.child(folder, 'eyecon-lightroom-voice-' .. os.time() .. '.txt')
    local file = io.open(path, 'wb')
    if not file then
        LrDialogs.message('Voice control could not start', 'It could not write to ' .. folder, 'critical')
        return
    end
    file:close()
    _G.eyeconVoiceSession = path
    LrDialogs.showBezel('Starting voice control', 2)

    LrTasks.startAsyncTask(function()
        -- cmd removes the outermost quotes; "start" returns at once and leaves the helper running.
        LrTasks.execute('"start "" /min powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'
            .. LrPathUtils.child(_PLUGIN.path, 'listen.ps1') .. '" -PhraseFile "'
            .. LrPathUtils.child(_PLUGIN.path, 'phrases.txt') .. '" -OutFile "' .. path .. '" -WhileRunning Lightroom"')
        local position, lines = 0, nil
        local waited, heardFromHelper = 0, false
        while _G.eyeconVoiceSession == path do
            position, lines = Session.readNew(path, position)
            for _, line in ipairs(lines) do
                heardFromHelper = true
                if _G.eyeconVoiceSession == path then handle(line) end
            end
            LrTasks.pcall(Voice.track)
            LrTasks.sleep(0.05)
            waited = waited + 0.05
            if not heardFromHelper and waited > 30 then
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
    LrDialogs.showBezel('Stopped listening', 2)
end

return Session
