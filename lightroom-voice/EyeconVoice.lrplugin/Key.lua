-- Saves the Gemini key where the listening helper and the Premiere panel both look for it.
local LrBinding = import 'LrBinding'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrFunctionContext = import 'LrFunctionContext'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'
local LrView = import 'LrView'

LrTasks.startAsyncTask(function()
    LrFunctionContext.callWithContext('Gemini key', function(context)
        local folder = LrPathUtils.child(LrPathUtils.getStandardFilePath('home'), 'AppData\\Roaming\\EyeconVoiceEditor')
        local path = LrPathUtils.child(folder, 'gemini-key.txt')
        local saved = LrFileUtils.exists(path)
        local typed = LrBinding.makePropertyTable(context)
        typed.key = ''
        local f = LrView.osFactory()
        local answer = LrDialogs.presentModalDialog({
            title = 'Gemini key',
            actionVerb = 'Save',
            contents = f:column {
                bind_to_object = typed,
                spacing = f:control_spacing(),
                f:static_text { title = saved and 'A key is saved. Paste a new one to replace it.' or 'Paste your Gemini key. Get one at aistudio.google.com/apikey' },
                f:password_field { value = LrView.bind 'key', width_in_chars = 45, immediate = true },
                f:static_text { title = 'What you say while Lightroom is in front goes to Google. Culling sends small copies of the pictures.' },
            },
        })
        local key = typed.key:gsub('%s', '')
        if answer ~= 'ok' or key == '' then return end
        LrFileUtils.createAllDirectories(folder)
        local file = io.open(path, 'wb')
        if not file then LrDialogs.message('The key could not be saved', path, 'critical') return end
        file:write(key)
        file:close()
        LrDialogs.showBezel('Key saved', 2)
    end)
end)
