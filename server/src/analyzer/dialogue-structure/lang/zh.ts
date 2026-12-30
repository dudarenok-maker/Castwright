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
  /* Not 一日, 当时, 是日, 是夜: they follow a real "say" too easily (`话说一日也说不完`,
     `话说当时痛快`, `却说是夜里丢的`). */
  storyTimeWords: [
    '这一日', '這一日', '这日', '這日', '这一天', '這一天', '那一日', '那日', '那一天',
    '次日', '翌日', '次早', '次晨', '当夜', '當夜', '当晚', '當晚', '当下', '當下', '当日', '當日',
  ],
  /* Not a surname that is also a word of its own behind 话说: 和, 于, 向, 对, 从, 连, 都, 还,
     过, 完, 许, 谢, 曾, 方, 任, 白, 高, 何, 钱, 金, 常, 易. */
  storySurnames: [
    '王', '李', '张', '張', '刘', '劉', '陈', '陳', '杨', '楊', '赵', '趙', '黄', '黃', '周', '吴', '吳',
    '徐', '孙', '孫', '胡', '朱', '林', '郭', '马', '馬', '罗', '羅', '梁', '宋', '郑', '鄭', '韩', '韓',
    '唐', '冯', '馮', '董', '萧', '蕭', '曹', '袁', '邓', '鄧', '傅', '沈', '彭', '吕', '呂', '苏', '蘇',
    '卢', '盧', '蒋', '蔣', '蔡', '贾', '賈', '丁', '魏', '薛', '叶', '葉', '阎', '閻', '潘', '杜', '夏',
    '钟', '鍾', '汪', '姜', '范', '陆', '陸', '邱', '秦', '崔', '史', '孔',
    '欧阳', '歐陽', '司马', '司馬', '上官', '诸葛', '諸葛', '夏侯', '皇甫', '令狐', '公孙', '公孫',
    '慕容', '长孙', '長孫', '独孤', '獨孤', '西门', '西門',
  ],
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
