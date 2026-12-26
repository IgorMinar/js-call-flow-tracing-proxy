---
'callamity': patch
---

Hide the helpers for object spread and rest that esbuild adds to an application, also when they are minified

Angular and Vite applications that are built for older browsers have them. A difference in such a helper counted as a difference in the application's own code, so the report left out the differences between libraries, and with them sometimes the actual cause.
