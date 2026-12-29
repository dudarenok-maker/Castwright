import type { LanguageConventions } from '../types.js';

/* Mandarin (Simplified + Traditional): quote-only dialogue, no dash-dialogue
   convention. No inflection to strip (nameStemmer is identity) and CJK has no
   inter-word spacing, so minStemLength stays permissive (1) — the CJK
   tokenizer gap itself is Task 3.5's problem, not this table's. */
export const zh: LanguageConventions = {
  language: 'zh',
  dialogueOpen: null,
  quotePairs: [
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
  ],
  // #2279 — `‘…’` is Mandarin's NESTED quote inside `“…”`; `"…"` appears in
  // web-converted texts that lost their curly glyphs. Secondary tier (#2288
  // M2): only fills gaps between primary runs.
  secondaryQuotePairs: [['‘', '’'], ['"', '"']],
  speechVerbStems: [
    '说', '道', '问', '答', '喊', '叫', '回答', '说道', '问道', '喃喃', '低语',
    '說', '問', '說道', '問道', '低語', // #6700 — traditional
  ],
  beatVerbStems: ['点头', '笑', '皱眉', '叹', '點頭', '皺眉', '嘆', '歎'],
  nonSpeechWords: [
    '知道', '难道', '難道', '道路', '街道', '味道', '道理', '小说', '小說', '问题', '問題', '笑话', '笑話',
  ],
  storyOpeners: ['却说', '卻說', '话说', '話說', '且说', '且說'],
  // #6491 — `A对B道：`: B is spoken to, A speaks.
  colonAddresseeMarkers: ['对', '對', '向', '朝', '冲', '衝', '跟', '给', '給', '问', '問', '看着', '看著', '望着', '望著',
    '对着', '對著', '冲着', '衝著', '朝着', '朝著', '向着', '向著', '告诉', '告訴', '指着', '指著', '盯着', '盯著', '瞪着', '瞪著',
    '谓', '謂', '指', '奏', '谕', '諭'],
  /* 的 only behind one of these: alone it closes `刚才提问的王明`, who speaks. */
  addresseeFillers: [
    '左右', '身边', '身邊', '旁边', '旁邊', '身旁', '两边', '兩邊', '了', '那', '这', '這',
    '左右的', '身边的', '身邊的', '旁边的', '旁邊的', '身旁的', '两边的', '兩邊的',
  ],
  quotedTermMaxChars: 6,
  nameStemmer: (t) => t,
  minStemLength: 1,
  pronouns: {
    firstPerson: /我/u,
    male: /他/u,
    female: /她/u,
  },
};
