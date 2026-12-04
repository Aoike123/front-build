# Break UI · screenshot review

Inspect the content already visible in the supplied frames. Compare short, long, empty, localized, and narrow-width examples when supplied.

| Visible case | Failure signatures |
| --- | --- |
| Long names, email addresses, paths, or translated actions | Text crosses a boundary, a badge wraps awkwardly, or a trailing menu is pushed out of view. End truncation hides the only distinguishing part of two names. |
| Mixed row heights and tall scripts | Avatars stretch into ovals, icons drift away from their labels, or a fixed edge cuts through a glyph or diacritic. |
| Sparse rows and missing media | An optional value leaves a dangling dash or separator. An avatar displays a broken image or an unreadable initial. |
| Counts, dates, and amounts | Singular and plural disagree, comparison values are truncated, numeric columns misalign, or raw values such as `NaN` and `undefined` appear. |
| Empty lists and long previews | Empty space gives no indication of the list state, a preview overlaps its action, or markup appears literally in the text. |

Record the visible value and the neighboring content it displaces or obscures. If only an abbreviated label is pictured, describe the ambiguity visible in that frame. A detail view or tooltip can establish recovery when it is also supplied.
