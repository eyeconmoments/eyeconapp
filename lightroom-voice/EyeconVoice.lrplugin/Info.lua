return {
    LrSdkVersion = 10.0,
    LrSdkMinimumVersion = 6.0,
    LrToolkitIdentifier = 'com.eyecon.lightroomvoice',
    LrPluginName = 'Voice Control',
    LrInitPlugin = 'Init.lua',
    LrForceInitPlugin = true,   -- so the floating button is there as soon as Lightroom opens
    -- Shown in every module under File > Plug-in Extras.
    LrExportMenuItems = {
        { title = 'Show or hide voice control', file = 'Toggle.lua' },
        { title = 'What can I say?', file = 'Help.lua' },
        { title = 'Gemini key', file = 'Key.lua' },
    },
    VERSION = { major = 0, minor = 7, revision = 0 },
}
