return {
    LrSdkVersion = 10.0,
    LrSdkMinimumVersion = 6.0,
    LrToolkitIdentifier = 'com.eyecon.lightroomvoice',
    LrPluginName = 'Voice Control',
    LrInitPlugin = 'Init.lua',
    -- Shown in every module under File > Plug-in Extras.
    LrExportMenuItems = {
        { title = 'Start or stop voice control', file = 'Toggle.lua' },
        { title = 'What can I say?', file = 'Help.lua' },
    },
    VERSION = { major = 0, minor = 1, revision = 0 },
}
