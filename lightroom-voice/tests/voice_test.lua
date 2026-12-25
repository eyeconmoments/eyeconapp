-- Runs the plugin's logic against a small stand-in for Lightroom. Run from the repo root.
local root = 'lightroom-voice/EyeconVoice.lrplugin/'
package.path = root .. '?.lua;' .. package.path

local function photo(id, settings)
    return {
        getRawMetadata = function(self, k)
            if k == 'fileFormat' then return LR.raw and 'RAW' or 'JPG' end
            return k == 'rating' and self.stars or k == 'pickStatus' and (self.flag or 0) or nil
        end,
        getFormattedMetadata = function() return id .. '.jpg' end,
        requestJpegThumbnail = function(_, _, _, fn) fn('jpeg' .. id) return {} end,
        localIdentifier = id, settings = settings,
        getDevelopSettings = function(self) return self.settings end,
        applyDevelopSettings = function(self, look)
            assert(LR.writing, 'needs write access')
            for k, v in pairs(look) do self.settings[k] = v end
        end,
    }
end

LR = { module = 'library', raw = true, undone = 0, time = 1000 }
local function reset()
    LR.photos = {}
    for i = 1, 8 do LR.photos[i] = photo(i, { Exposure = 0, Temperature = 5000, CropLeft = i / 10, MaskGroupBasedCorrections = i }) end
    LR.index, LR.count = 1, 1
end
reset()
local catalog = {
    getTargetPhoto = function() return LR.photos[LR.index] end,
    setSelectedPhotos = function(_, _, list) LR.chosen = list end,
    getTargetPhotos = function()
        local out = {}
        for i = LR.index, LR.index + LR.count - 1 do out[#out + 1] = LR.photos[i] end
        return out
    end,
    getMultipleSelectedOrAllPhotos = function() return LR.cull end,
    withWriteAccessDo = function(_, _, fn) LR.writing = true; fn(); LR.writing = false; return 'executed' end,
}
local function current() return LR.photos[LR.index].settings end
local modules = {
    LrApplication = { activeCatalog = function() return catalog end },
    LrApplicationView = { getCurrentModuleName = function() return LR.module end, switchToModule = function(m) LR.module = m end,
        showView = function(v) LR.view = v; if v == 'grid' then LR.module = 'library' end end, zoomIn = function() end, zoomOut = function() end },
    LrDevelopController = {
        getRange = function(p)
            if p == 'Temperature' and LR.raw then return 2000, 50000 end
            if p == 'Exposure' then return -5, 5 end
            return -100, 100
        end,
        getValue = function(p) assert(LR.module == 'develop'); return current()[p] or 0 end,
        setValue = function(p, v) assert(LR.module == 'develop'); current()[p] = v end,
        resetToDefault = function(p) current()[p] = 0 end,
        selectTool = function() end, setAutoTone = function() end, setAutoWhiteBalance = function() end,
        resetAllDevelopAdjustments = function() end,
    },
    LrSelection = {
        selectFirstPhoto = function() LR.index, LR.count = 1, 1 end,
        nextPhoto = function() LR.index, LR.count = math.min(LR.index + 1, #LR.photos), 1 end,
        previousPhoto = function() LR.index, LR.count = LR.index - 1, 1 end,
        setRating = function(n) LR.photos[LR.index].stars = n end,
        extendSelection = function(side, n) LR.count = LR.count + n; if side == 'left' then LR.index = LR.index - n end end,
        selectAll = function() LR.index, LR.count = 1, #LR.photos end,
        selectNone = function() end, flagAsPick = function() end, flagAsReject = function() end, removeFlag = function() end,
        setColorLabel = function(c) LR.label = c end,
    },
    LrTasks = { sleep = function() if LR.whileWaiting then LR.whileWaiting() end end, pcall = pcall, startAsyncTask = function(fn) fn() end },
    LrDate = { currentTime = function() return LR.time end },
    LrUndo = { canRedo = function() return true end, redo = function() end, canUndo = function() return true end, undo = function() LR.undone = LR.undone + 1 end },
    LrDialogs = { showBezel = function(t) LR.shown = t end, confirm = function() return 'ok' end, message = function() end },
    LrFileUtils = { createAllDirectories = function(p) os.execute('mkdir -p ' .. p) end, delete = os.remove, exists = function(p) local f = io.open(p); if f then f:close() end return f ~= nil end },
    LrPathUtils = { child = function(a, b) return a .. '/' .. b end },
}
function import(name) return assert(modules[name], name) end

local Voice = require 'Voice'
local function near(a, b) assert(math.abs(a - b) < 1e-6, tostring(a) .. ' is not ' .. tostring(b)) end

-- To begin with, plus and minus move exposure, up and down temperature.
assert(Voice.mode() == 'Temperature + Exposure')
local wasTemperature = current().Temperature
Voice.act('plus plus'); Voice.act('drop'); near(current().Exposure, 0.2)
Voice.act('up'); near(current().Temperature, wasTemperature + 200)
Voice.act('down'); Voice.act('minus'); near(current().Exposure, 0); near(current().Temperature, wasTemperature)

-- Sliders: one step per word, within the slider's limits.
assert(Voice.act('activate exposure') == 'Exposure +0.00  (say plus or minus)')
assert(LR.module == 'develop')
assert(Voice.act('up up up up up') == 'Exposure +1.00')
assert(Voice.mode() == 'Exposure')
Voice.act('down'); near(current().Exposure, 0.8)
Voice.act('activate temperature'); Voice.act('up up'); near(current().Temperature, 5400)
near(current().Exposure, 0.8)
LR.raw = false; current().Temperature = 98; Voice.act('up'); near(current().Temperature, 100)
LR.raw = true; current().Temperature = 5400

-- Same again copies the last picture's look but not its crop or masks.
Voice.act('next')
assert(LR.index == 2)
-- Then it goes to the next picture, and a "next" said straight after out of habit doesn't skip one.
Voice.act('same again'); assert(LR.index == 3)
Voice.act('next'); assert(LR.index == 3)
Voice.act('next'); assert(LR.index == 4)
LR.time = LR.time + 10
Voice.act('same again'); assert(LR.index == 5); near(LR.photos[4].settings.Exposure, 0)
LR.time = LR.time + 10
Voice.act('next'); assert(LR.index == 6)
LR.index = 2; Voice.track()
near(current().Exposure, 0.8); near(current().Temperature, 5400)
near(current().CropLeft, 0.2); assert(current().MaskGroupBasedCorrections == 2)

-- Batch edit: the last picture's look onto everything selected, and nothing else.
LR.photos[2].settings.Exposure = 1
Voice.act('next'); Voice.act('select next three')
assert(Voice.act('batch edit') == 'Batch edit: 4 pictures')
for i = 3, 6 do near(LR.photos[i].settings.Exposure, 1) end
near(LR.photos[7].settings.Exposure, 0)

-- Copy to selected uses the picture you are on.
LR.photos[3].settings.Exposure = 2
assert(Voice.act('copy to selected') == 'Copied to 3 pictures')
near(LR.photos[4].settings.Exposure, 2); near(LR.photos[2].settings.Exposure, 1)

-- Clicking to another picture (not by voice) also updates what "last" means.
LR.index, LR.count = 8, 1; Voice.track()
Voice.act('same again'); near(LR.photos[8].settings.Exposure, 2)

-- Choosing in the Library: "next" leaves pictures unrated and never leaves the Library.
reset(); LR.module = 'library'
assert(Voice.act('next next next') == nil and LR.index == 4)
Voice.act('five'); assert(LR.index == 5)   -- rating moves on by itself
Voice.act('three stars')
assert(LR.photos[4].stars == 5 and LR.photos[5].stars == 3 and LR.photos[3].stars == nil)
Voice.act('previous'); Voice.act('no stars'); assert(LR.photos[5].stars == 0 and LR.index == 5)
assert(LR.module == 'library')

-- A slider stays chosen on the next picture, with no "activate".
Voice.act('exposure'); Voice.act('plus plus'); near(current().Exposure, 0.4)
assert(Voice.act('next') == 'Exposure +0.00')
Voice.act('minus'); near(current().Exposure, -0.2)

-- Everyday selecting. Stars on several pictures keep the selection.
reset(); LR.module = 'library'
Voice.act('select all'); assert(LR.count == 8)
Voice.act('four'); assert(LR.index == 1 and LR.count == 8)
reset(); LR.index = 6; Voice.act('select previous five'); assert(LR.index == 1 and LR.count == 6)
Voice.act('red label'); assert(LR.label == 'red')

-- Quick edit: every selected picture moves from where it was, without leaving the Library.
LR.keys = nil; Voice.pressKeys = function(k) LR.keys = k end
reset(); for _, p in ipairs(LR.photos) do p.settings = { Exposure2012 = p.localIdentifier / 10, Temperature = 5000, Tint = 3 } end
Voice.act('select all'); Voice.act('quick edit')
Voice.act('exposure'); assert(Voice.act('plus plus') == 'exposure +0.4 on 8 pictures')
near(LR.photos[1].settings.Exposure2012, 0.5); near(LR.photos[8].settings.Exposure2012, 1.2)
Voice.act('temperature'); Voice.act('minus'); near(LR.photos[5].settings.Temperature, 4800); near(LR.photos[5].settings.Tint, 3)
Voice.act('auto'); assert(LR.keys == 'ctrl+u' and LR.module == 'library')
Voice.act('straighten'); assert(LR.photos[8].settings.PerspectiveUpright == 3 and LR.module == 'library')
LR.raw = false; Voice.act('plus'); near(LR.photos[2].settings.IncrementalTemperature, 5); LR.raw = true
Voice.act('go to develop'); LR.keys = nil; Voice.act('auto'); assert(LR.keys == nil and LR.module == 'develop')
reset(); Voice.act('straighten'); assert(current().PerspectiveUpright == 3 and current().CropConstrainToWarp == 1)

Voice.act('undo that'); assert(LR.undone == 1)

-- Culling: verdicts land on the right pictures, your own flags are kept, groups break at a pause.
local Cull = require 'Cull'
LR.cull = {}
for i = 1, 40 do
    LR.cull[i] = { flag = i == 3 and 1 or 0, time = i <= 15 and 1000 + i or 2000 + i,
        getRawMetadata = function(self, k) if k == 'pickStatus' then return self.flag elseif k == 'dateTimeOriginal' then return self.time end end,
        setRawMetadata = function(self, _, v) assert(LR.writing); self.flag = v end,
        requestJpegThumbnail = function(_, _, _, fn) fn('jpeg' .. i) return {} end }
end
local sizes = {}
Cull.requestFile = os.tmpname()
LR.whileWaiting = function()
    local f = io.open(Cull.requestFile, 'rb')
    local text = f and f:read('*a') or ''
    if f then f:close() end
    if not text:find('\nend$') then return end
    os.remove(Cull.requestFile)
    local verdicts = {}
    for path in text:gmatch('([^\r\n]+%.jpg)') do
        local n = tonumber(io.open(path):read('*a'):match('%d+'))
        verdicts[#verdicts + 1] = n % 5 == 0 and -1 or n % 4 == 0 and 1 or 0
    end
    sizes[#sizes + 1] = #verdicts
    Cull.reply(table.concat(verdicts, ' '), nil)
end
assert(Voice.act('cull these pictures') == 'Culling 39 pictures')
assert(table.concat(sizes, ' ') == '14 24 1', table.concat(sizes, ' '))
assert(LR.cull[3].flag == 1 and LR.cull[4].flag == 1 and LR.cull[5].flag == -1 and LR.cull[6].flag == 0 and LR.cull[40].flag == -1)
assert(LR.shown == '39 culled: 8 picks, 8 rejects', LR.shown)
LR.cull[1].flag = 0
LR.whileWaiting = function() Cull.reply(nil, 'Gemini did not accept the key') end
Voice.act('cull these'); assert(LR.shown == 'Gemini did not accept the key. 0 culled: 0 picks, 0 rejects', LR.shown)
LR.whileWaiting = nil; LR.cull = { LR.cull[1] }; Cull.start = function() return 'Culling' end

-- Everything the helper listens for does something, except "stop listening", which Session handles.
for line in io.lines(root .. 'phrases.txt') do
    if line:find('^up') then line = 'up down plus minus drop plus' elseif line:find('%*') then line = 'next next previous' end
    if line ~= 'stop listening' and line ~= 'stop editing' and not line:find('cull') then
        reset(); LR.index = 2; Voice.currentPhoto = LR.photos[2]; Voice.lastPhoto = LR.photos[1]; Voice.slider = 'tint'
        if line == 'copy to selected' then LR.count = 2 end
        local good, why = pcall(Voice.act, line)
        assert(good, line .. ': ' .. tostring(type(why) == 'table' and why.message or why))
        assert(why ~= nil or line:find('^zoom') or line:find('view') or line:find('go to') or line:find('crop') or line:find('next')
            or line == 'full picture' or line == 'compare', line .. ' did nothing')
    end
end
assert(Voice.act('something else') == nil)

-- The AI editor. It is told what is on screen, and its steps change only what they say.
local Editor = require 'Editor'
Editor.requestFile = os.tmpname()
local function read(name) local f = assert(io.open(Editor.requestFile .. name, 'rb')); local t = f:read('*a'); f:close(); return t end
reset(); LR.module = 'library'; LR.index, LR.count = 2, 3; current().Exposure2012 = 0.5
Editor.look()
local seen = read('.look.txt')
assert(seen:find('Pictures selected: 3', 1, true) and seen:find('Exposure 0.5 (-5 to 5)', 1, true) and seen:find('\nend$'), seen)
assert(read('.look.jpg') == 'jpeg2')
os.remove(Editor.requestFile .. '.look.txt'); os.remove(Editor.requestFile .. '.look.jpg')
assert(Editor.run('adjust selected Exposure+0.3 Contrast=-20 SaturationAdjustmentGreen-15 Temperature+400') == 'Edited 3 pictures')
near(LR.photos[2].settings.Exposure2012, 0.8); near(LR.photos[3].settings.Exposure, 0.3); near(LR.photos[4].settings.Contrast, -20)
near(LR.photos[3].settings.SaturationAdjustmentGreen, -15); near(LR.photos[3].settings.Temperature, 5400); near(LR.photos[5].settings.Exposure, 0)
Editor.run('adjust current ConvertToGrayscale=1 Exposure=99'); assert(LR.photos[2].settings.ConvertToGrayscale == true)
near(LR.photos[2].settings.Exposure2012, 5); assert(LR.photos[3].settings.ConvertToGrayscale == nil)
for _, bad in ipairs({ 'adjust current CropLeft=1', 'adjust current', 'adjust current nothing', 'delete all', 'select everything 0' }) do
    assert(not pcall(Editor.run, bad), bad)
end
LR.photos[3].stars, LR.photos[6].stars = 4, 5
assert(Editor.run('select rated 4') == 'Selected 2 pictures' and LR.chosen[2] == LR.photos[6])
assert(not pcall(Editor.run, 'select picked 0'))
Editor.run('go_to 5'); assert(LR.index == 5)
Voice.act('select first three'); assert(LR.index == 1 and LR.count == 3)
reset(); LR.count = 3
local asked = {}
LR.whileWaiting = function()
    local f = io.open(Editor.requestFile .. '.each', 'rb')
    if not f then return end
    asked[#asked + 1] = f:read('*a'); f:close(); os.remove(Editor.requestFile .. '.each')
    if #asked == 3 then Editor.reply(nil, 'The limit is used up') else Editor.reply('Exposure=' .. #asked, nil) end
end
Editor.run('edit_each make them warm'); LR.whileWaiting = nil
near(LR.photos[1].settings.Exposure, 1); near(LR.photos[2].settings.Exposure, 2); near(LR.photos[3].settings.Exposure, 0)
assert(asked[2]:find('^make them warm\nExposure=1\n') and LR.shown == 'The limit is used up. Edited 2 pictures', LR.shown)
assert(not Editor.running)
-- "Fix that one" is only the picture in front.
asked = {}; reset(); LR.index, LR.count = 2, 3
LR.whileWaiting = function()
    if not os.rename(Editor.requestFile .. '.each', Editor.requestFile .. '.done') then return end
    os.remove(Editor.requestFile .. '.done'); asked[#asked + 1] = true; Editor.reply('Exposure=1', nil)
end
Editor.run('edit_one fix it'); LR.whileWaiting = nil
assert(#asked == 1 and LR.shown == 'Edited 1 picture', LR.shown)
near(LR.photos[2].settings.Exposure, 1); near(LR.photos[3].settings.Exposure, 0)

-- Reading the helper's file: only whole lines, each once.
local Session = require 'Session'
local path = os.tmpname()
local function write(text) local f = io.open(path, 'ab'); f:write(text); f:close() end
write('{"a":1}\n{"b"')
local pos, lines = Session.readNew(path, 0)
assert(#lines == 1 and lines[1] == '{"a":1}')
write(':2}\n')
pos, lines = Session.readNew(path, pos)
assert(#lines == 1 and lines[1] == '{"b":2}')
pos, lines = Session.readNew(path, pos)
assert(#lines == 0)
os.remove(path)
print('All Lightroom checks passed')
