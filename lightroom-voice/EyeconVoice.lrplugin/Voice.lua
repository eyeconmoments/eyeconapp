-- What each phrase does in Lightroom. phrases.txt lists what the helper listens for.
local LrApplication = import 'LrApplication'
local LrApplicationView = import 'LrApplicationView'
local LrDevelopController = import 'LrDevelopController'
local LrSelection = import 'LrSelection'
local LrTasks = import 'LrTasks'
local LrDate = import 'LrDate'
local LrUndo = import 'LrUndo'
local Cull = require 'Cull'

-- quick: after "quick edit", sliders change every selected picture and stay in the Library.
-- both: to begin with, and after "temperature and exposure", plus and minus move exposure, up and down temperature. Naming one slider ends it.
-- pressKeys: set by Session; has the helper press a Lightroom shortcut.
local Voice = { slider = 'exposure', currentPhoto = nil, lastPhoto = nil, quick = false, both = true, pressKeys = nil }

-- One "up" moves the slider by step. Temperature is in kelvin for raw files, so it has its own step there.
local SLIDERS = {
    temperature = { param = 'Temperature', step = 5, rawStep = 200 },
    tint = { param = 'Tint', step = 5 },
    exposure = { param = 'Exposure', step = 0.2 },
    contrast = { param = 'Contrast', step = 5 },
    highlights = { param = 'Highlights', step = 5 },
    shadows = { param = 'Shadows', step = 5 },
    whites = { param = 'Whites', step = 5 },
    blacks = { param = 'Blacks', step = 5 },
    texture = { param = 'Texture', step = 5 },
    clarity = { param = 'Clarity', step = 5 },
    dehaze = { param = 'Dehaze', step = 5 },
    vibrance = { param = 'Vibrance', step = 5 },
    saturation = { param = 'Saturation', step = 5 },
    sharpening = { param = 'Sharpness', step = 5 },
}

local NUMBERS = { zero = 0, no = 0, one = 1, two = 2, three = 3, four = 4, five = 5, six = 6, seven = 7, eight = 8, nine = 9, ten = 10,
    fifteen = 15, twenty = 20, thirty = 30, fifty = 50 }

-- Settings that belong to one particular picture, so they are never copied to another.
local OWN_SETTINGS = { '^Crop', '^Retouch', '^RedEye', '^MaskGroup', '^GradientBased', '^CircularGradient',
    '^PaintBased', '^Perspective', '^Upright', '^orientation' }

local function samePhoto(a, b)
    return a ~= nil and b ~= nil and a.localIdentifier == b.localIdentifier
end

-- Remembers the picture you were on before this one. Called often, so clicking to a picture counts too.
function Voice.track()
    local photo = LrApplication.activeCatalog():getTargetPhoto()
    if photo and not samePhoto(photo, Voice.currentPhoto) then
        Voice.lastPhoto = Voice.currentPhoto
        Voice.currentPhoto = photo
    end
end

local function describe(name, value)
    local text = name:sub(1, 1):upper() .. name:sub(2)
    if name == 'exposure' then return string.format('%s %+.2f', text, value) end
    return string.format('%s %d', text, math.floor(value + 0.5))
end

local function ensureDevelop()
    if LrApplicationView.getCurrentModuleName() ~= 'develop' then
        LrApplicationView.switchToModule('develop')
        LrTasks.sleep(0.5)
    end
end

local function quickEditing()
    return Voice.quick and LrApplicationView.getCurrentModuleName() == 'library'
end

local function selectedPhotos()
    local catalog = LrApplication.activeCatalog()
    if not catalog:getTargetPhoto() then error({ message = 'Select a picture first' }) end
    return catalog:getTargetPhotos()
end

local function pictures(count)
    return count == 1 and '1 picture' or count .. ' pictures'
end

local function changePhotos(undoName, change)
    local result = LrApplication.activeCatalog():withWriteAccessDo(undoName, change, { timeout = 10 })
    if result == 'aborted' then error({ message = 'Lightroom was busy, please say it again' }) end
end

local function chosenSlider()
    if not Voice.slider then error({ message = 'Say "activate exposure" (or another slider) first' }) end
    if not quickEditing() then ensureDevelop() end
    return SLIDERS[Voice.slider]
end

local function isRaw(photo)
    local format = photo:getRawMetadata('fileFormat')
    return format == 'RAW' or format == 'DNG'
end

-- Quick edit: moves the slider on every selected picture from wherever each one is now.
local function nudgeSelected(s, steps)
    local photos = selectedPhotos()
    local name = 'Quick edit ' .. Voice.slider
    changePhotos(name, function()
        for _, photo in ipairs(photos) do
            local now, change = photo:getDevelopSettings(), {}
            local key, step, low, high = s.param, s.step, -100, 100
            if key == 'Temperature' or key == 'Tint' then
                if not isRaw(photo) then key = 'Incremental' .. key
                elseif s.rawStep then step, low, high = s.rawStep, 2000, 50000
                else low, high = -150, 150 end
                change.WhiteBalance = 'Custom'
                if key == 'Temperature' then change.Tint = now.Tint elseif key == 'Tint' then change.Temperature = now.Temperature end
            elseif now[key .. '2012'] then key = key .. '2012' end   -- what Lightroom calls today's version of the slider
            if s.param == 'Exposure' then low, high = -5, 5 elseif s.param == 'Sharpness' then low, high = 0, 150 end
            change[key] = math.max(low, math.min(high, (now[key] or 0) + steps * step))
            photo:applyDevelopSettings(change, name)
        end
    end)
    local moved = steps * (s.rawStep and isRaw(photos[1]) and s.rawStep or s.step)
    return string.format(s.param == 'Exposure' and '%s %+.1f on %s' or '%s %+d on %s', Voice.slider, moved, pictures(#photos))
end

local function nudge(steps)
    local s = chosenSlider()
    if quickEditing() then return nudgeSelected(s, steps) end
    local low, high = LrDevelopController.getRange(s.param)
    local step = (s.rawStep and high > 1000) and s.rawStep or s.step
    local value = LrDevelopController.getValue(s.param) + steps * step
    value = math.max(low, math.min(high, value))
    LrDevelopController.setValue(s.param, value)
    return describe(Voice.slider, value)
end

local function copyLook(from, targets, undoName)
    LrTasks.sleep(0.3)   -- lets Lightroom finish saving the last slider move
    local look = {}
    for key, value in pairs(from:getDevelopSettings()) do
        local own = false
        for _, pattern in ipairs(OWN_SETTINGS) do
            if key:find(pattern) then own = true end
        end
        if not own then look[key] = value end
    end
    local count = 0
    changePhotos(undoName, function()
        for _, photo in ipairs(targets) do
            if not samePhoto(photo, from) then
                photo:applyDevelopSettings(look, undoName)
                count = count + 1
            end
        end
    end)
    return count
end

-- Positive goes forward. In Develop the chosen slider stays chosen, so show where it is on the new picture.
local function changePicture(count)
    for _ = 1, math.abs(count) do
        if count > 0 then LrSelection.nextPhoto() else LrSelection.previousPhoto() end
        LrTasks.sleep(0.05)
        Voice.track()
    end
    if Voice.slider and LrApplicationView.getCurrentModuleName() == 'develop' then
        LrTasks.sleep(0.3)
        return describe(Voice.slider, LrDevelopController.getValue(SLIDERS[Voice.slider].param))
    end
end

local function lastPhoto()
    if not Voice.lastPhoto then error({ message = 'Go to the picture you want to copy, then to this one' }) end
    return Voice.lastPhoto
end

-- In the Library grid, because elsewhere stars, labels and quick edits only reach the picture in front.
local function selectAll()
    LrApplicationView.showView('grid')
    LrTasks.sleep(0.3)
    LrSelection.selectAll()
    LrTasks.sleep(0.2)
    return 'Selected ' .. pictures(#selectedPhotos())
end

-- The Auto button. In quick edit the shortcut for Quick Develop's one, which does every selected picture.
local function auto()
    if quickEditing() then
        Voice.pressKeys('ctrl+u')
        return 'Auto on ' .. pictures(#selectedPhotos())
    end
    ensureDevelop()
    LrDevelopController.setAutoTone()
    return 'Auto'
end

-- Plugins can't press the crop tool's Auto button, so this uses Transform's Level, which finds the horizon the
-- same way, and crops off the empty corners.
local function straighten()
    local photos = selectedPhotos()
    if not quickEditing() then
        ensureDevelop()
        LrDevelopController.selectTool('loupe')
        photos = { LrApplication.activeCatalog():getTargetPhoto() }
    end
    changePhotos('Straighten', function()
        for _, photo in ipairs(photos) do
            photo:applyDevelopSettings({ EnableTransform = true, PerspectiveUpright = 3, CropConstrainToWarp = 1 }, 'Straighten')
        end
    end)
    return 'Straightened ' .. pictures(#photos)
end

local function bothSliders()
    if not quickEditing() then ensureDevelop() end
    Voice.both = true
    Voice.slider = 'exposure'
    return 'Plus and minus: exposure.  Up and down: temperature'
end

-- "Reset that" is then for whichever of the two moved last.
local function nudgeBoth(exposure, temperature)
    local messages = {}
    if exposure ~= 0 then Voice.slider = 'exposure' messages[#messages + 1] = nudge(exposure) end
    if temperature ~= 0 then Voice.slider = 'temperature' messages[#messages + 1] = nudge(temperature) end
    return table.concat(messages, ', ')
end

-- When "same again" last moved on by itself, so that a "next" said out of habit doesn't skip a picture.
local movedOn = 0

local ACTIONS = {
    ['temperature and exposure'] = bothSliders,
    ['exposure and temperature'] = bothSliders,
    ['temperature exposure'] = bothSliders,
    ['same again'] = function()
        local from = lastPhoto()
        selectedPhotos()
        copyLook(from, { LrApplication.activeCatalog():getTargetPhoto() }, 'Same again')
        -- As with stars, moving on would lose a selection of several.
        if #selectedPhotos() == 1 then
            changePicture(1)
            movedOn = LrDate.currentTime()
        end
        return 'Same again'
    end,
    ['batch edit'] = function()
        local from = lastPhoto()
        return 'Batch edit: ' .. pictures(copyLook(from, selectedPhotos(), 'Batch edit'))
    end,
    ['copy to selected'] = function()
        local all = selectedPhotos()
        if #all < 2 then error({ message = 'Select the other pictures too' }) end
        return 'Copied to ' .. pictures(copyLook(LrApplication.activeCatalog():getTargetPhoto(), all, 'Copy to selected'))
    end,
    ['select all'] = selectAll,
    ['select none'] = function() LrSelection.selectNone() return 'Nothing selected' end,
    ['pick'] = function() LrSelection.flagAsPick() return 'Picked' end,
    ['reject'] = function() LrSelection.flagAsReject() return 'Rejected' end,
    ['remove flag'] = function() LrSelection.removeFlag() return 'Flag removed' end,
    ['zoom in'] = function() LrApplicationView.zoomIn() end,
    ['zoom out'] = function() LrApplicationView.zoomOut() end,
    ['grid view'] = function() LrApplicationView.showView('grid') end,
    ['full picture'] = function()
        LrApplicationView.showView(LrApplicationView.getCurrentModuleName() == 'develop' and 'develop_loupe' or 'loupe')
    end,
    ['compare'] = function() LrApplicationView.showView('compare') end,
    ['before and after'] = function()
        ensureDevelop()
        LrApplicationView.showView('develop_before_after_horiz')
        return 'Say "full picture" to go back'
    end,
    ['go to library'] = function() LrApplicationView.switchToModule('library') end,
    ['go to develop'] = function() Voice.quick = false LrApplicationView.switchToModule('develop') end,
    ['open crop'] = function() ensureDevelop() LrDevelopController.selectTool('crop') end,
    ['close crop'] = function() ensureDevelop() LrDevelopController.selectTool('loupe') end,
    ['quick edit'] = function()
        LrApplicationView.showView('grid')
        Voice.quick = true
        return 'Quick edit: ' .. pictures(#selectedPhotos()) .. '. Say "auto", or a slider'
    end,
    ['auto'] = auto,
    ['auto tone'] = auto,
    ['straighten'] = straighten,
    ['auto straighten'] = straighten,
    ['auto white balance'] = function()
        if quickEditing() then
            Voice.pressKeys('ctrl+shift+u')
            return 'Auto white balance on ' .. pictures(#selectedPhotos())
        end
        ensureDevelop() LrDevelopController.setAutoWhiteBalance()
        return 'Auto white balance'
    end,
    ['reset picture'] = function() ensureDevelop() LrDevelopController.resetAllDevelopAdjustments() return 'Picture reset' end,
    ['redo that'] = function()
        if not LrUndo.canRedo() then error({ message = 'Nothing to redo' }) end
        LrUndo.redo()
        return 'Redone'
    end,
    ['undo that'] = function()
        if not LrUndo.canUndo() then error({ message = 'Nothing to undo' }) end
        LrUndo.undo()
        return 'Undone'
    end,
    ['reset that'] = function()
        local s = chosenSlider()
        ensureDevelop()
        LrDevelopController.resetToDefault(s.param)
        return describe(Voice.slider, LrDevelopController.getValue(s.param))
    end,
}

for _, words in ipairs({ 'cull these pictures', 'cull these', 'cull the pictures', 'cull these photos', 'cull these images', 'cull the images',
    'cull the photos', 'start culling' }) do
    ACTIONS[words] = Cull.start
end
ACTIONS['stop culling'] = Cull.stop
ACTIONS['undo'] = ACTIONS['undo that']
ACTIONS['redo'] = ACTIONS['redo that']
for _, colour in ipairs({ 'red', 'yellow', 'green', 'blue', 'purple' }) do
    ACTIONS[colour .. ' label'] = function() LrSelection.setColorLabel(colour) return colour .. ' label' end
end
ACTIONS['no label'] = function() LrSelection.setColorLabel('none') return 'No label' end

-- For the floating button: what plus and minus are moving.
function Voice.mode()
    if Voice.both then return 'Temperature + Exposure' end
    return Voice.slider:sub(1, 1):upper() .. Voice.slider:sub(2)
end

-- Carries out a phrase and returns the text to show, if any. Problems you can fix are raised as {message = ...}.
function Voice.act(phrase)
    Voice.track()
    local justMovedOn = LrDate.currentTime() - movedOn < 1.5
    movedOn = 0
    local message
    local slider = phrase:match('^activate (%a+)$') or phrase   -- "activate" is optional
    local stars = phrase:match('^(%a+) stars?$') or phrase
    local side, more = phrase:match('^select (%a+) (%a+)$')
    if slider and SLIDERS[slider] then
        Voice.slider = slider
        Voice.both = false
        if quickEditing() then return slider .. ' on ' .. pictures(#selectedPhotos()) .. '  (say plus or minus)' end
        ensureDevelop()
        message = describe(slider, LrDevelopController.getValue(SLIDERS[slider].param)) .. '  (say plus or minus)'
    elseif (side == 'next' or side == 'previous') and NUMBERS[more] then
        LrSelection.extendSelection(side == 'next' and 'right' or 'left', NUMBERS[more])
        message = 'Selected the ' .. side .. ' ' .. more
    elseif side == 'first' and NUMBERS[more] then
        LrSelection.selectFirstPhoto()
        LrTasks.sleep(0.1)
        LrSelection.extendSelection('right', NUMBERS[more] - 1)
        message = 'Selected the first ' .. more
    elseif stars and NUMBERS[stars] and NUMBERS[stars] <= 5 then
        LrSelection.setRating(NUMBERS[stars])
        message = NUMBERS[stars] == 0 and 'No stars' or string.rep('\226\152\133', NUMBERS[stars])   -- that many stars
        -- Moving on would lose a selection of several, so only do it for a single picture.
        if NUMBERS[stars] > 0 and #selectedPhotos() == 1 then
            LrTasks.sleep(0.1)   -- so the stars land on this picture, not the next
            changePicture(1)
        end
    elseif phrase == 'next' and justMovedOn then
        message = 'Already on the next picture'
    elseif ACTIONS[phrase] then
        message = ACTIONS[phrase]()
    else
        local steps, ups, moves, words = 0, 0, 0, 0   -- ups: how much of steps was "up" and "down"
        for word in phrase:gmatch('%a+') do
            if word == 'up' or word == 'plus' then steps = steps + 1
            elseif word == 'down' or word == 'minus' or word == 'drop' then steps = steps - 1
            elseif word == 'next' then moves = moves + 1
            elseif word == 'previous' then moves = moves - 1
            else return nil end
            if word == 'up' then ups = ups + 1 elseif word == 'down' then ups = ups - 1 end
            words = words + 1
        end
        if words == 0 then return nil end
        if phrase:find('next') or phrase:find('previous') then message = changePicture(moves)
        elseif Voice.both then message = nudgeBoth(steps - ups, ups)
        else message = nudge(steps) end
    end
    Voice.track()
    return message
end

return Voice
