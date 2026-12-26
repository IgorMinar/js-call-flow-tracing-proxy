/**
 * The logo: a broken "C". Its two halves are the two executions, and the crack between them is the place where they
 * diverge. The colors are those of the two versions in reports.
 */
const SHAPES = `<path class="a" d="M2.55 14.25A14.95 14.95 0 0 1 29.18 6.8L22.47 12.04A6.44 6.44 0 0 0 11.13 14.52L5.71 11.39L5.91 16.19Z"/><path class="b" d="M2.49 17.1A14.95 14.95 0 0 0 29.18 25.2L22.47 19.96A6.44 6.44 0 0 1 11.11 17.4L8.4 15.83L8.6 20.63Z"/>`;

/** For a page that has the colors in its style sheet. The name of the tool is next to it. */
export const INLINE_LOGO: string = `<svg class="logo" viewBox="0 0 32 32" aria-hidden="true">${SHAPES}</svg>`;

/** For a file or an icon. */
export const LOGO: string = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32"><title>Callamity</title><style>.a{fill:#c65200}.b{fill:#0b57a8}@media(prefers-color-scheme:dark){.a{fill:#ffb27d}.b{fill:#8fc4ff}}</style>${SHAPES}</svg>`;
