---
'callamity': minor
---

Say where the values that differ are from

The values that `--explain` finds are from inside a function, and from all of its calls. The report didn't say so, which made a name such as `arguments[0]` hard to understand. Now each value says which function it's in, and the section explains what is left out.

If one version has no values of its own, the report listed the ones that both have, without a note. Now it has one:

```
    `arguments[0]` (/zone.js:1382:33), in `addEventListener`
      a: "click" (also in b)
      b: several values: "error"; "popstate"
```

A list with more than five values now says how many are missing. In JSON, these are the new fields `shared` and `moreValues` of a value.
