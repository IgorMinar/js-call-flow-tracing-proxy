/**
 * The logo: a "C" of two executions that start at the same call, and then one of them goes wrong. The colors are those
 * of the two versions in reports.
 */
const SHAPES = `<g fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="3.8"><path class="a" d="M4.5 16A11.5 11.5 0 0 1 25 8.7"/><path class="b" d="M4.5 16A11.5 11.5 0 0 0 11.5 26.6L16.2 21.4L18.4 28.6L25.5 22.6"/></g><circle class="start" cx="4.5" cy="16" r="3.3"/>`;

/** For a page that has the colors in its style sheet. The name of the tool is next to it. */
export const INLINE_LOGO: string = `<svg class="logo" viewBox="0 0 32 32" aria-hidden="true">${SHAPES}</svg>`;

/** For a file or an icon. */
export const LOGO: string = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32"><title>Callamity</title><style>.a{stroke:#c65200}.b{stroke:#0b57a8}.start{fill:#1b1e21}@media(prefers-color-scheme:dark){.a{stroke:#ffb27d}.b{stroke:#8fc4ff}.start{fill:#e7e9ec}}</style>${SHAPES}</svg>`;
