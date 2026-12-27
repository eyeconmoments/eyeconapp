-- The hands and eyes of the AI editor. The helper asks what you are looking at (Editor.look), Gemini decides what to
-- do, and each step comes back here (Editor.run). It can only do what is in this file and Voice.lua, and never deletes.
local LrApplication = import 'LrApplication'
local LrApplicationView = import 'LrApplicationView'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrSelection = import 'LrSelection'
local LrTasks = import 'LrTasks'
local Cull = require 'Cull'
local Voice = require 'Voice'

-- requestFile: set by Session; the helper watches it and its neighbours.
local Editor = { requestFile = nil, running = false }
local SIZE = 768        -- longest side of the picture the AI sees, in pixels
local ASK_FIRST = 60    -- check before looking at more than this many, one by one

-- What the AI may change, with the range of each. Lightroom adds "2012" to the names of some.
local SETTINGS = {
    { 'Temperature', 2000, 50000 }, { 'Tint', -150, 150 },
    { 'Exposure', -5, 5 }, { 'Contrast', -100, 100 }, { 'Highlights', -100, 100 }, { 'Shadows', -100, 100 },
    { 'Whites', -100, 100 }, { 'Blacks', -100, 100 }, { 'Texture', -100, 100 }, { 'Clarity', -100, 100 },
    { 'Dehaze', -100, 100 }, { 'Vibrance', -100, 100 }, { 'Saturation', -100, 100 },
    { 'Sharpness', 0, 150 }, { 'LuminanceSmoothing', 0, 100 }, { 'ColorNoiseReduction', 0, 100 },
    { 'PostCropVignetteAmount', -100, 100 }, { 'GrainAmount', 0, 100 },
    { 'SplitToningShadowHue', 0, 360 }, { 'SplitToningShadowSaturation', 0, 100 },
    { 'SplitToningHighlightHue', 0, 360 }, { 'SplitToningHighlightSaturation', 0, 100 },
    { 'ConvertToGrayscale', 0, 1 },
}
for _, kind in ipairs({ 'Hue', 'Saturation', 'Luminance' }) do
    for _, colour in ipairs({ 'Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta' }) do
        SETTINGS[#SETTINGS + 1] = { kind .. 'Adjustment' .. colour, -100, 100 }
    end
end
local RANGES = {}
for _, s in ipairs(SETTINGS) do RANGES[s[1]] = s end

local function isRaw(photo)
    local format = photo:getRawMetadata('fileFormat')
    return format == 'RAW' or format == 'DNG'
end

-- Lightroom's own name for a setting on this picture, its range and its value now.
local function find(photo, now, name)
    local s = RANGES[name]
    local key, low, high = name, s[2], s[3]
    if (name == 'Temperature' or name == 'Tint') and not isRaw(photo) then key, low, high = 'Incremental' .. name, -100, 100
    elseif now[name .. '2012'] ~= nil then key = name .. '2012' end
    local value = now[key]
    if type(value) == 'boolean' then value = value and 1 or 0 end
    return key, low, high, tonumber(value) or 0
end

local function describe(photo)
    local now, out = photo:getDevelopSettings(), {}
    for _, s in ipairs(SETTINGS) do
        local _, low, high, value = find(photo, now, s[1])
        out[#out + 1] = string.format('%s %g (%g to %g)', s[1], value, low, high)
    end
    local flag = photo:getRawMetadata('pickStatus')
    return 'File: ' .. tostring(photo:getFormattedMetadata('fileName')) .. ', ' .. (isRaw(photo) and 'raw' or 'JPEG')
        .. '\nStars: ' .. (photo:getRawMetadata('rating') or 0) .. ', flag: ' .. (flag == 1 and 'pick' or flag == -1 and 'reject' or 'none')
        .. '\nSettings now, with ranges: ' .. table.concat(out, ', ')
end

-- The last line is "end", so the helper can tell when it has all been written.
local function write(path, text)
    local file = io.open(path, 'wb')
    if not file then error({ message = 'Voice control could not write to ' .. path }) end
    file:write(text .. '\nend')
    file:close()
end

-- Tells the helper what is on screen: words in .look.txt and the picture in .look.jpg.
function Editor.look()
    local catalog = LrApplication.activeCatalog()
    local photo = catalog:getTargetPhoto()
    local text = 'Screen: ' .. LrApplicationView.getCurrentModuleName()
    if photo then
        text = text .. '\nPictures selected: ' .. #catalog:getTargetPhotos() .. '\nThe picture in front:\n' .. describe(photo)
        if Voice.slider then text = text .. '\nSlider chosen by voice: ' .. Voice.slider end
        Cull.saveCopy(photo, Editor.requestFile .. '.look.jpg', SIZE)
    else
        text = text .. '\nNo picture is selected.'
    end
    write(Editor.requestFile .. '.look.txt', text)
end

-- changes: "Exposure+0.5 Contrast=20". + and - move a setting from where it is on each picture, = sets it.
local function adjust(photos, changes, undoName)
    local list = {}
    for name, how, amount in changes:gmatch('(%a+)([=+-])(%-?[%d.]+)') do
        amount = tonumber(amount)
        if not RANGES[name] or not amount then error({ message = 'I can not change ' .. name }) end
        list[#list + 1] = { name = name, set = how == '=', amount = how == '-' and -amount or amount }
    end
    if #list == 0 then error({ message = 'There was nothing to change' }) end
    local result = LrApplication.activeCatalog():withWriteAccessDo(undoName, function()
        for _, photo in ipairs(photos) do
            local now, change = photo:getDevelopSettings(), {}
            for _, c in ipairs(list) do
                local key, low, high, value = find(photo, now, c.name)
                value = math.max(low, math.min(high, c.set and c.amount or value + c.amount))
                if c.name == 'ConvertToGrayscale' then value = value >= 0.5 end
                change[key] = value
                -- Lightroom only takes the two together, and not under "As Shot".
                if key == 'Temperature' or key == 'Tint' then
                    change.WhiteBalance = 'Custom'
                    change.Temperature = change.Temperature or now.Temperature
                    change.Tint = change.Tint or now.Tint
                elseif key:find('^Incremental') then change.WhiteBalance = 'Custom' end
                if key:find('^SplitToning') then change.EnableSplitToning = true end
            end
            photo:applyDevelopSettings(change, undoName)
        end
    end, { timeout = 10 })
    if result == 'aborted' then error({ message = 'Lightroom was busy, please say it again' }) end
end

local function pictures(count) return count == 1 and '1 picture' or count .. ' pictures' end

local function selected()
    local catalog = LrApplication.activeCatalog()
    if not catalog:getTargetPhoto() then error({ message = 'Select a picture first' }) end
    return catalog:getTargetPhotos()
end

local TESTS = {
    picked = function(p) return p:getRawMetadata('pickStatus') == 1 end,
    rejected = function(p) return p:getRawMetadata('pickStatus') == -1 end,
    unflagged = function(p) return p:getRawMetadata('pickStatus') == 0 end,
    rated = function(p, n) return (p:getRawMetadata('rating') or 0) >= math.max(1, n) end,
    unrated = function(p) return (p:getRawMetadata('rating') or 0) == 0 end,
}

-- Picks out pictures from everything on show, such as the ones with four stars or more.
local function selectWhere(kind, n)
    LrApplicationView.showView('grid')
    LrTasks.sleep(0.3)
    LrSelection.selectAll()
    LrTasks.sleep(0.2)
    local found = {}
    for _, photo in ipairs(selected()) do
        if TESTS[kind](photo, n) then found[#found + 1] = photo end
    end
    if #found == 0 then
        LrSelection.selectNone()
        error({ message = 'There are none of those here' })
    end
    LrApplication.activeCatalog():setSelectedPhotos(found[1], found)
    return 'Selected ' .. pictures(#found)
end

-- Called by Session with what the AI chose for one picture.
function Editor.reply(changes, problem)
    Editor.answer = { changes = changes, problem = problem }
end

local function ask(photo, goal, last)
    local copy = Editor.requestFile .. '.each.jpg'
    if not Cull.saveCopy(photo, copy, SIZE) then return nil end
    Editor.answer = nil
    write(Editor.requestFile .. '.each', goal .. '\n' .. last .. '\n' .. describe(photo))
    local waited = 0
    while not Editor.answer and waited < 90 do
        if not Editor.running then return nil end
        LrTasks.sleep(0.1)
        waited = waited + 0.1
    end
    if not Editor.answer then error({ message = 'Google took too long' }) end
    if Editor.answer.problem then error({ message = Editor.answer.problem }) end
    return Editor.answer.changes
end

-- Has the AI look at each selected picture and edit it by itself, keeping the set alike.
local function editEach(goal, photos)
    if Editor.running then error({ message = 'Still editing. Say "stop editing" to stop' }) end
    photos = photos or selected()
    if #photos > ASK_FIRST and LrDialogs.confirm('Edit ' .. #photos .. ' pictures one by one?',
        'A small copy of each goes to Google. The free plan has a daily limit, so it may stop part of the way.', 'Edit', 'Cancel') ~= 'ok' then
        return 'Not editing'
    end
    Editor.running = true
    LrTasks.startAsyncTask(function()
        local done, last = 0, 'none yet'
        local ok, problem = LrTasks.pcall(function()
            for _, photo in ipairs(photos) do
                if not Editor.running then break end
                local changes = ask(photo, goal, last)
                if changes and changes ~= '' then
                    adjust({ photo }, changes, 'AI edit')
                    last = changes
                end
                if Editor.running then
                    done = done + 1
                    LrDialogs.showBezel('Edited ' .. done .. ' of ' .. #photos, 2)
                end
            end
        end)
        Editor.running = false
        local copy = Editor.requestFile .. '.each.jpg'
        if LrFileUtils.exists(copy) then LrFileUtils.delete(copy) end
        local text = 'Edited ' .. pictures(done)
        if not ok then text = (type(problem) == 'table' and problem.message or tostring(problem)) .. '. ' .. text end
        LrDialogs.showBezel(text, 5)
    end)
    return 'Editing ' .. pictures(#photos) .. '. Say "stop editing" to stop'
end

-- Carries out one step and returns the text to show, if any.
function Editor.run(step)
    local kind, rest = step:match('^(%S+) ?(.*)$')
    if kind == 'command' then return Voice.act(rest) end
    if kind == 'adjust' then
        local on, changes = rest:match('^(%a+) (.*)$')
        local photos = selected()
        if on ~= 'selected' then photos = { LrApplication.activeCatalog():getTargetPhoto() } end
        adjust(photos, changes or '', 'AI edit')
        return 'Edited ' .. pictures(#photos)
    end
    if kind == 'select' then
        local which, count = rest:match('^(%a+) (%d+)$')
        if TESTS[which] then return selectWhere(which, tonumber(count)) end
        error({ message = 'I can not select those' })
    end
    if kind == 'go_to' then
        LrSelection.selectFirstPhoto()
        for _ = 2, math.min(tonumber(rest) or 1, 500) do LrSelection.nextPhoto() end
        return 'Picture ' .. rest
    end
    if kind == 'edit_each' then return editEach(rest) end
    if kind == 'edit_one' then selected() return editEach(rest, { LrApplication.activeCatalog():getTargetPhoto() }) end
    error({ message = 'I do not know how to do that yet' })
end

function Editor.stop()
    if not Editor.running then error({ message = 'Not editing' }) end
    Editor.running = false
    return 'Stopping'
end

return Editor
