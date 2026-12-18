# Test-only Noto Serif CJK subsets

These four files hold only the glyphs the cover tests draw, so no test or CI job
downloads a font. They are not the shipped fonts: the server downloads those from
`server/assets/fonts/cjk-manifest.json`. Licence: `OFL.txt` in this directory.

## Glyphs covered

The characters of `煤落委托书` and `石炭落ちの依頼`, plus the space, `。` and `、`.
`O’Brien` and other Latin runs are drawn with Lora, so they are not here.

## Rebuild

Run once by a maintainer, only when a test needs another character. Needs
`pip install fonttools` (built with 4.69.1) and the four full files named in the
manifest in the current directory.

```bash
for f in NotoSerifSC-Regular NotoSerifSC-SemiBold NotoSerifJP-Regular NotoSerifJP-SemiBold; do
  pyftsubset "$f.otf" \
    --unicodes=U+0020,U+3001,U+3002,U+3061,U+306E,U+4E66,U+4F9D,U+59D4,U+6258,U+70AD,U+7164,U+77F3,U+843D,U+983C \
    --name-IDs='*' \
    --output-file="$f.subset.otf"
done
```

`--name-IDs='*'` keeps every name record, including the copyright and licence ones.
