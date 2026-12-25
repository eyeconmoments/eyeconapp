local LrDialogs = import 'LrDialogs'
LrDialogs.message('Things you can say', table.concat({
    '"Activate exposure" (or temperature, tint, contrast, highlights, shadows, whites, blacks, texture, clarity, dehaze, vibrance, saturation, sharpening), or just "exposure"',
    '"Up, up, up" or "down, down": moves that slider one step for each word',
    '"Reset that": puts that slider back',
    '"Next" and "previous": change picture',
    '"Same again": gives this picture the look of the last picture you were on',
    '"Select next five": adds the next five pictures to the selection (one to ten)',
    '"Batch edit": gives every selected picture the look of the last picture you were on',
    '"Copy to selected": gives the other selected pictures the look of this one',
    '"Undo that"',
    '"Stop listening"',
}, '\n\n'), 'info')
