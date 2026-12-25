local LrDialogs = import 'LrDialogs'
LrDialogs.message('Things you can say', table.concat({
    '"Exposure" (or temperature, tint, contrast, highlights, shadows, whites, blacks, texture, clarity, dehaze, vibrance, saturation, sharpening)',
    '"Plus, plus" or "minus" ("up" and "down" work too): moves that slider one step for each word. It stays on that slider when you change picture',
    '"Reset that": puts that slider back',
    '"Next, next, next" and "previous": change picture',
    '"Five" or "five star" (one to five): rates the picture and goes to the next one. "No stars" clears it and stays',
    '"Same again": gives this picture the look of the last picture you were on',
    '"Select all", "select none", "select next ten" or "select previous ten" (one to ten, fifteen, twenty, thirty, fifty)',
    '"Batch edit": gives every selected picture the look of the last picture you were on',
    '"Copy to selected": gives the other selected pictures the look of this one',
    '"Pick", "reject", "remove flag", "red label" (or yellow, green, blue, purple), "no label"',
    '"Zoom in", "zoom out", "grid view", "full picture", "compare", "before and after", "go to library", "go to develop"',
    '"Quick edit": in the Library, sliders and "auto" now change every selected picture. "Go to develop" ends it',
    '"Straighten": levels the picture and stays on the colour page',
    '"Open crop", "close crop", "auto tone", "auto white balance", "reset picture", "undo", "redo"',
    '"Stop listening", or click the floating button. Click it again to start',
}, '\n\n'), 'info')
