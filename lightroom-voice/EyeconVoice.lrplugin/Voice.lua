-- What each phrase does in Lightroom. phrases.txt lists what the helper listens for.
local LrApplication = import 'LrApplication'
local LrApplicationView = import 'LrApplicationView'
local LrDevelopController = import 'LrDevelopController'
local LrSelection = import 'LrSelection'
local LrTasks = import 'LrTasks'
local LrUndo = import 'LrUndo'

local Voice = { slider = nil, currentPhoto = nil, lastPhoto = nil }

-- One "up" moves the slider by step. Temperature is in kelvin for raw files, so it has its own step there.
local SLIDERS = {
    temperature = { param = 'Temperature', step = 5, rawStep = 200 },
    tint = { param = 'Tint', step = 5 },
    exposure = { param = 'Exposure', step = 0.1 },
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

local function chosenSlider()
    if not Voice.slider then error({ message = 'Say "activate exposure" (or another slider) first' }) end
    ensureDevelop()
    return SLIDERS[Voice.slider]
end

local function nudge(steps)
    local s = chosenSlider()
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
    local result = LrApplication.activeCatalog():withWriteAccessDo(undoName, function()
        for _, photo in ipairs(targets) do
            if not samePhoto(photo, from) then
                photo:applyDevelopSettings(look, undoName)
                count = count + 1
            end
        end
    end, { timeout = 10 })
    if result == 'aborted' then error({ message = 'Lightroom was busy, please say it again' }) end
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

local function selectedPhotos()
    local catalog = LrApplication.activeCatalog()
    if not catalog:getTargetPhoto() then error({ message = 'Select a picture first' }) end
    return catalog:getTargetPhotos()
end

local function pictures(count)
    return count == 1 and '1 picture' or count .. ' pictures'
end

local ACTIONS = {
    ['same again'] = function()
        local from = lastPhoto()
        selectedPhotos()
        copyLook(from, { LrApplication.activeCatalog():getTargetPhoto() }, 'Same again')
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
    ['select all'] = function() LrSelection.selectAll() return 'Selected all' end,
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
    ['go to develop'] = function() LrApplicationView.switchToModule('develop') end,
    ['open crop'] = function() ensureDevelop() LrDevelopController.selectTool('crop') end,
    ['close crop'] = function() ensureDevelop() LrDevelopController.selectTool('loupe') end,
    ['auto tone'] = function() ensureDevelop() LrDevelopController.setAutoTone() return 'Auto tone' end,
    ['auto white balance'] = function() ensureDevelop() LrDevelopController.setAutoWhiteBalance() return 'Auto white balance' end,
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
        LrDevelopController.resetToDefault(s.param)
        return describe(Voice.slider, LrDevelopController.getValue(s.param))
    end,
}

ACTIONS['undo'] = ACTIONS['undo that']
ACTIONS['redo'] = ACTIONS['redo that']
for _, colour in ipairs({ 'red', 'yellow', 'green', 'blue', 'purple' }) do
    ACTIONS[colour .. ' label'] = function() LrSelection.setColorLabel(colour) return colour .. ' label' end
end
ACTIONS['no label'] = function() LrSelection.setColorLabel('none') return 'No label' end

-- Carries out a phrase and returns the text to show, if any. Problems you can fix are raised as {message = ...}.
function Voice.act(phrase)
    Voice.track()
    local message
    local slider = phrase:match('^activate (%a+)$') or phrase   -- "activate" is optional
    local stars = phrase:match('^(%a+) stars?$') or phrase
    local side, more = phrase:match('^select (%a+) (%a+)$')
    if slider and SLIDERS[slider] then
        ensureDevelop()
        Voice.slider = slider
        message = describe(slider, LrDevelopController.getValue(SLIDERS[slider].param)) .. '  (say plus or minus)'
    elseif (side == 'next' or side == 'previous') and NUMBERS[more] then
        LrSelection.extendSelection(side == 'next' and 'right' or 'left', NUMBERS[more])
        message = 'Selected the ' .. side .. ' ' .. more
    elseif stars and NUMBERS[stars] and NUMBERS[stars] <= 5 then
        LrSelection.setRating(NUMBERS[stars])
        message = NUMBERS[stars] == 0 and 'No stars' or string.rep('\226\152\133', NUMBERS[stars])   -- that many stars
        -- Moving on would lose a selection of several, so only do it for a single picture.
        if NUMBERS[stars] > 0 and #selectedPhotos() == 1 then
            LrTasks.sleep(0.1)   -- so the stars land on this picture, not the next
            changePicture(1)
        end
    elseif ACTIONS[phrase] then
        message = ACTIONS[phrase]()
    else
        local steps, moves, words = 0, 0, 0
        for word in phrase:gmatch('%a+') do
            if word == 'up' or word == 'plus' then steps = steps + 1
            elseif word == 'down' or word == 'minus' then steps = steps - 1
            elseif word == 'next' then moves = moves + 1
            elseif word == 'previous' then moves = moves - 1
            else return nil end
            words = words + 1
        end
        if words == 0 then return nil end
        if phrase:find('next') or phrase:find('previous') then message = changePicture(moves) else message = nudge(steps) end
    end
    Voice.track()
    return message
end

return Voice
