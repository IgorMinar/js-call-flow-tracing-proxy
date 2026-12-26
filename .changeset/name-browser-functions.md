---
'callamity': minor
---

Name the functions that run instead, also if they aren't recorded

With `--explain`, the report only said that a version "calls another function instead" if the function had no source code in the recordings. Now it says what is known about it, such as `the browser's addEventListener of another frame`. That's a common reason why the changes of a script such as Zone.js don't work:

```
reason: both versions get to the call of `button.addEventListener` (/app.js:3:23), but in B, it runs another function: the browser's `addEventListener` of another frame
```

If it isn't always the same function, the report lists them. In JSON, they are in the new field `alternatives` of a finding's `reason`:

```json
[{ "from": "browser", "name": "addEventListener", "ofAnotherFrame": true }]
```
