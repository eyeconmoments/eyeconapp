-- "Cull these pictures": small copies go to the listening helper, which asks Gemini, and the verdicts become pick and
-- reject flags. Pictures you have already flagged are left alone, and nothing is ever deleted.
local LrApplication = import 'LrApplication'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'

-- requestFile: set by Session; the helper watches it.
local Cull = { requestFile = nil, running = false }
local SIZE = 768          -- longest side of the copies, in pixels
local ASK_FIRST = 300     -- check before sending more than this many

-- Groups pictures taken close together, so near-duplicates are judged side by side.
function Cull.groups(photos)
    local timed = {}
    for i, photo in ipairs(photos) do
        timed[i] = { photo = photo, time = photo:getRawMetadata('dateTimeOriginal') or 0, order = i }
    end
    table.sort(timed, function(a, b)
        if a.time ~= b.time then return a.time < b.time end
        return a.order < b.order
    end)
    local groups, group = {}, {}
    for i, item in ipairs(timed) do
        local pause = i > 1 and item.time - timed[i - 1].time > 10
        if #group >= 24 or (#group >= 12 and pause) then
            groups[#groups + 1] = group
            group = {}
        end
        group[#group + 1] = item.photo
    end
    if #group > 0 then groups[#groups + 1] = group end
    return groups
end

-- Saves a small JPEG of the picture. False if Lightroom can't make one.
function Cull.saveCopy(photo, path, size)
    local jpeg, done
    -- Kept in a variable because Lightroom drops the request once nothing refers to it.
    local request = photo:requestJpegThumbnail(size, size, function(data)
        if data then jpeg = data end
        done = true
    end)
    local waited = 0
    while not done and waited < 20 do
        LrTasks.sleep(0.05)
        waited = waited + 0.05
    end
    request = nil
    if not jpeg then return false end
    local file = io.open(path, 'wb')
    if not file then return false end
    file:write(jpeg)
    file:close()
    return true
end

-- Called by Session with what the helper answered.
function Cull.reply(verdicts, problem)
    Cull.answer = { verdicts = verdicts, problem = problem }
end

local function ask(files)
    Cull.answer = nil
    local request = io.open(Cull.requestFile, 'wb')
    if not request then error({ message = 'Culling could not write its list' }) end
    request:write(table.concat(files, '\r\n') .. '\r\nend')
    request:close()
    local waited = 0
    while not Cull.answer and waited < 240 do
        if not Cull.running then return nil end
        LrTasks.sleep(0.1)
        waited = waited + 0.1
    end
    if not Cull.answer then error({ message = 'Gemini took too long' }) end
    if Cull.answer.problem then error({ message = Cull.answer.problem }) end
    local verdicts = {}
    for n in Cull.answer.verdicts:gmatch('%-?%d+') do verdicts[#verdicts + 1] = tonumber(n) end
    return verdicts
end

local function cullGroup(group, folder, count)
    local files, sent = {}, {}
    for i, photo in ipairs(group) do
        if not Cull.running then return end
        local path = LrPathUtils.child(folder, i .. '.jpg')
        if Cull.saveCopy(photo, path, SIZE) then
            files[#files + 1] = path
            sent[#sent + 1] = photo
        end
    end
    if #sent == 0 then return end
    local verdicts = ask(files)
    if not verdicts then return end
    local result = LrApplication.activeCatalog():withWriteAccessDo('Cull pictures', function()
        for i, photo in ipairs(sent) do
            local verdict = verdicts[i] or 0
            -- Checked again here in case you flagged it yourself in the meantime.
            if verdict ~= 0 and photo:getRawMetadata('pickStatus') == 0 then
                photo:setRawMetadata('pickStatus', verdict)
                if verdict > 0 then count.picks = count.picks + 1 else count.rejects = count.rejects + 1 end
            end
        end
    end, { timeout = 30 })
    if result == 'aborted' then error({ message = 'Lightroom was busy' }) end
    count.done = count.done + #sent
end

function Cull.start()
    if Cull.running then error({ message = 'Already culling. Say "stop culling" to stop' }) end
    local photos = {}
    for _, photo in ipairs(LrApplication.activeCatalog():getMultipleSelectedOrAllPhotos()) do
        if not photo:getRawMetadata('isVideo') and photo:getRawMetadata('pickStatus') == 0 then photos[#photos + 1] = photo end
    end
    if #photos == 0 then error({ message = 'No unflagged pictures here' }) end
    if #photos > ASK_FIRST and LrDialogs.confirm('Cull ' .. #photos .. ' pictures?',
        'Small copies of all of them go to Google Gemini, which charges your key a little for each.', 'Cull', 'Cancel') ~= 'ok' then
        return 'Not culling'
    end
    Cull.running = true
    LrTasks.startAsyncTask(function()
        local folder = Cull.requestFile .. '-pictures'
        LrFileUtils.createAllDirectories(folder)
        local count = { done = 0, picks = 0, rejects = 0 }
        local ok, problem = LrTasks.pcall(function()
            for _, group in ipairs(Cull.groups(photos)) do
                if not Cull.running then break end
                cullGroup(group, folder, count)
                LrDialogs.showBezel('Culled ' .. count.done .. ' of ' .. #photos, 2)
            end
        end)
        for i = 1, 24 do
            local copy = LrPathUtils.child(folder, i .. '.jpg')
            if LrFileUtils.exists(copy) then LrFileUtils.delete(copy) end
        end
        LrFileUtils.delete(folder)
        Cull.running = false
        local text = count.done .. ' culled: ' .. count.picks .. ' picks, ' .. count.rejects .. ' rejects'
        if not ok then text = (type(problem) == 'table' and problem.message or tostring(problem)) .. '. ' .. text end
        LrDialogs.showBezel(text, 5)
    end)
    return 'Culling ' .. #photos .. (#photos == 1 and ' picture' or ' pictures')
end

function Cull.stop()
    if not Cull.running then error({ message = 'Not culling' }) end
    Cull.running = false
    return 'Stopping'
end

return Cull
