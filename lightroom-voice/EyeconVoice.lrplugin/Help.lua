local LrDialogs = import 'LrDialogs'
LrDialogs.message('Things you can say', table.concat({
    '"Exposure" (or temperature, tint, contrast, highlights, shadows, whites, blacks, texture, clarity, dehaze, vibrance, saturation, sharpening)',
    '"Plus, plus" or "minus" ("up" and "down" work too): moves that slider one step for each word. It stays on that slider when you change picture',
    '"Reset that": puts that slider back',
    '"Next, next, next" and "previous": change picture',
    '"Five" or "five star" (one to five): rates the picture and goes to the next one. "No stars" clears it and stays',
    '"Same again": gives this picture the look of the last picture you were on',
    '"Select next five": adds the next five pictures to the selection (one to ten)',
    '"Batch edit": gives every selected picture the look of the last picture you were on',
    '"Copy to selected": gives the other selected pictures the look of this one',
    '"Undo that"',
    '"Stop listening"',
}, '\n\n'), 'info')
