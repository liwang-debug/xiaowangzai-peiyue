// 用户的配乐 skill「las-us-vertical-music」（2026-12-25 起替换旧的 SevenLcc 配乐 skill）。
// 分析本集和写 Suno 提示词都从这里取规则；skill 更新时改这一个文件。
// 用户要求一切按 skill 来；只有每集首数按用户要求固定为 3–5 首。
'use strict';

const FUNCTIONS = ['羞辱施压', '强势追责', '打脸反转', '金额误会加码', '求饶动摇', '最后通牒', '暗中报复', '珍物被毁', '愤怒反抗', '强行压制', '获救', '权贵登场', '身份认证揭晓', '反派假胜利',
  '暧昧斗嘴', '青春心动', '成人亲密', '秘密险些暴露', '奇幻反差', '家庭接纳', '长辈赠礼', '失去哀伤', '日常铺垫', '疑云线索', '结尾悬念'];

// 默认偏好：用户明确写了别的要求时以用户写的为准
const TASTE = [
  '声音偏好（用户在「剧情与音乐方向」里另有要求时以用户为准）：',
  '- 现代影视、流行、电子混合制作。不要民谣、乡村、尤克里里和原声吉他扫弦；也不默认古典室内乐、典雅木管对答、大交响乐或预告片史诗。只写 North American、cinematic 这类标签不算有方向，要落到律动、音色、旋律和制作上。',
  '- 对白要清楚：密度和音区为对白留空间，但不为此把编曲降成单一循环。',
  '- 编曲要复杂、饱满、有层次：靠声部互动、和声发展、贝斯走向、节奏错位、音色进出和段落变化，不是堆乐器，也不是从头满铺。',
  '- 明亮电吉他、活鼓、旋律贝斯的青春流行摇滚，只在剧情或用户明确要青春感时用，不套给每个暧昧场景。',
  '- 家庭迎接、家宴、长辈赠礼：温厚、平和、成熟、从容、郑重，编曲丰富；不蹦跳、不稀薄催眠、不宏大加冕。',
];

const JUDGE = [
  '看清谁控制局面、谁知道什么、此刻受伤或受辱的是谁、下一拍结果如何，沿这些变化划段，不按每句对白切歌。每段先用一句话想清情绪走向，例如「珍物被毁的震痛 → 愤怒反抗 → 遭到强行压制」。',
  '分清三件事：需要不同情绪功能或声音身份才是新的一首；抽掉鼓、加高音动机、换和声、加强贝斯是同曲变化，写进 change；短暂留白、碎裂声、耳光、惊呼是停乐或音效，不算另一首音乐。',
  '常见判断：',
  '- 羞辱施压：低频脉冲、短动机、冷硬节奏，不提前奏响胜利主题。受辱、反抗、被压制、获救、反转不是同一种「紧张」。',
  '- 强势追责、反转：稳定有力的节拍、清晰的权威动机，重音落在命令和控制权变化上。',
  '- 金额误会加码：揭晓前悬停，揭晓后重击或更强变奏，不自动变滑稽。求饶动摇：抽去部分鼓，低频与和声不解决。',
  '- 珍物被毁：落地处留白给音效，之后是震痛，抬头质问再推进愤怒；后面仍被按住逼跪，就不提前做成打脸成功。',
  '- 暧昧斗嘴：短问答动机、律动、断拍。秘密险些暴露：线索识别时递进，圆谎时换节奏，不把整场铺成搞笑。',
  '- 权贵登场：到场先建立权威；反派误以为获救时保留未解决的和声；行礼、称呼或认证之后才释放反转主题。出场不等于胜利，不默认军乐或加冕曲。',
  '- 奇幻变身：前段庄重、危险或华丽，变身点停乐，后段转惊愕、尴尬或机敏喜剧。涉及儿童形态时只做非性化的奇幻或喜剧。',
  '- 成人亲密：只用于成年、清醒、自愿的角色，用律动、声部和和声表达吸引、试探和回应，不写性行为；下药、无法同意或未成年的情节按危险或压迫处理。',
  '- 不要把所有碎裂、耳光和震惊都配成相同的重击。',
];

const WRITE = [
  '英文提示词把这些内容自然地写成一段，不列标题：',
  '1. 用途与核心情绪：instrumental screen underscore，具体是哪一种冲突、吸引或家庭感。角色只写关系，如 a humiliated young man、a commanding minister。',
  '2. 声音方向与律动：具体的现代制作方向、建议 BPM、节拍感和力度。',
  '3. 编曲职责：谁负责低频基础、谁负责节奏、谁是主旋律、谁来回应、什么纹理。不列一串互相竞争的乐器。',
  '4. 复杂度机制：按这首需要选用动机变奏、对位、独立贝斯、切分、和声变化、八度回应、配器递进，不强制全用。',
  '5. 发展与剪辑：开头怎么进、情绪怎么转、哪里短空白、怎么加强或结束，写成自然的音乐段落。高潮靠旋律音域、声部、鼓组活动、低频重量和配器宽度的真实变化，不是只加音量。',
  '6. 对白与排除项：音量和频段清楚；只写这首最可能跑偏的声音。默认排除 vocals、folk、country、acoustic strumming；要吟唱的那首不排除 vocals。',
  '- 避免只靠 complex arrangement、cinematic、North American 三个泛词。一首里不要同时要求互相拉扯的主导情绪。',
  '- 每首的用途和走向明确不同，不能只换标题和 BPM。',
];

const RECIPES = [
  ['公开羞辱、追责、金额加码', 'Instrumental contemporary screen underscore for a public power confrontation at an elite charity gala. Cold authority, humiliation and escalating financial stakes. 102 BPM. Tight interlocking low-string ostinatos, articulated synth bass, hard piano accents, crisp hybrid percussion and a tense upper-register countermotif. Develop a short authority theme through changing bass movement, harmonic suspensions and rhythmic variations. Immediate pressure, brief suspended gaps before revelations, stronger returns after each escalation, and clean breaks for commands. Full modern television production with space for dialogue. No vocals, folk, country, acoustic strumming, ballroom jazz or oversized trailer climax.'],
  ['珍物被毁、愤怒、被压制', 'Instrumental dramatic underscore for a modern romantic thriller. A treasured family necklace is deliberately destroyed, turning stunned hurt into wounded fury. 100 BPM, dark minor harmony. Deep synth bass, interlocking cello and viola patterns, hard piano accents, crisp hybrid drums and expressive upper strings. Introduce a clear high-piano motif with aching suspensions, answered by upper violins. Keep it restrained after the opening shock, then make it more insistent as anger rises. Evolving bass movement, layered countermotifs and rhythmic density changes. Brief suspended gaps, a forceful confrontation section, then a heavier oppressive variation as the hero is restrained. Space for dialogue, unresolved ending. No vocals, folk, acoustic guitar, triumphant melody or horror screeches.'],
  ['权贵登场与反转', 'Instrumental contemporary power-reveal score. A commanding arrival, false confidence among the antagonists, then a devastating reversal. 96 BPM, deliberate half-time weight. Articulated synth bass, interlocking low strings, punchy hybrid percussion, restrained low brass and a clear upper-piano melody. Develop an authority motif through bass variations, counter-rhythms and suspended harmony. Immediate imposing entrance, controlled unresolved procession, lighter dialogue passages, a brief suspended gap, then a broader full-ensemble theme for the revelation. End with tense authority, leaving consequences open. No vocals, folk, acoustic strumming, military march or oversized coronation fanfare.'],
  ['青春斗嘴（只在要青春感时）', 'Instrumental American teen romantic-comedy score. Youthful attraction, cheeky banter and charming awkwardness. 112 BPM. Bright clean electric-guitar responses, melodic electric bass, punchy live drums, sparkling piano and colorful synth layers. Interlocking hooks, rich chord voicings, moving basslines, syncopated accents and evolving counterlines. Immediate inviting melody, brief stop-time breaks for deadpan replies, fuller returns as the heroine takes control. A compact witty ending and clear dialogue space. No vocals, folk, country, acoustic strumming, aggressive punk or cartoon comedy.'],
  ['长辈接纳、赠礼', "Instrumental contemporary family-drama underscore. Loving parents welcome their son's partner, share dinner and present a treasured heirloom. Peaceful, deeply warm, mature and gracious. 80 BPM. Expressive piano, layered strings, lyrical cello, warm analog textures, rounded electric bass and restrained soft electronic percussion. A developed heartfelt theme, independent inner voices, flowing countermelodies, nuanced chord extensions and gentle harmonic movement. Begin full and embracing, vary the theme through dinner, then broaden the harmony for the gift without a grand climax. Clear dialogue space, subtle pulse, warm resolution. No vocals, folk, country, acoustic strumming, bouncy comedy, lounge jazz or royal fanfare."],
];

// 无词吟唱：剧情需要或用户点名时用
const VOICE = [
  '无词吟唱按需使用：默认纯器乐。剧情真的需要（如成年、清醒、自愿的亲密戏，情感需要人声推到顶点）或用户点名时，才在那一首写 wordless vocals（旋律、哼唱、非露骨的呼吸质感），写明 no lyrics，且不再写 instrumental only 或 no vocals。不要因为一首用了就全剧都用；用户说不要吟唱就一首都不写。',
  '要强人声时把它写成前景主旋律（close-miked、foreground），不要写成 distant ambient vocal pad。前段克制试探，中段拉长乐句、叠入回应声部，峰值用完整有力的开口长音持续几个乐句，前后要有反差。不要让所有亲密戏都自动强高潮。',
];
const VOICE_RECIPE = ['成人亲密、强人声', 'Dark, passionate vocal-led screen score for a consensual adult scene in a contemporary mafia romance. Dangerous attraction, deliberate teasing and willing emotional surrender. 90 BPM, weighty half-time pulse with urgent fine subdivisions. Prominent close-miked female wordless vocals, opening with intimate low humming between unfinished phrases. A firm sliding bass motif is answered by a delayed upper vocal line. Develop dark electric-piano voicings, chromatic inner lines, interlocking synth figures and expressive cello counterpoint. Gradually activate kicks, ghost snares and rolling percussion while expanding melody and harmony. Before the peak, briefly expose voice and bass over a suspended chord, then return with full drums, deep sub-bass, soaring strings, octave doubles and answering harmonies, sustaining a full-voice peak across several phrases. Clear dialogue passages and distinct edit points. No lyrics, no explicit sexual sounds, no folk, country, acoustic strumming, relaxed lounge groove or festival EDM drop.'];

// 只看用户要的方向：「避开」那行和「不要…」不算
function asks(brief, words) {
  const text = String(brief ?? '').split('\n').filter((line) => !/^\s*避开/.test(line)).join('\n');
  return text.split(/[\n。；;，,.!！]/).some((part) => words.test(part) && !/不要|不用|不需要|无需|没有|避免|排除|去掉|拒绝|\b(?:no|not|without|avoid)\b/i.test(part));
}
const asksVoice = (brief) => asks(brief, /吟唱|哼唱|无词人声|人声旋律|wordless|humming/i);
// 用户自己写了不要（模型写的「风格 / 避开」行不算）
const refusesVoice = (brief) => String(brief ?? '').split(/[\n。；;，,！]/).some((part) => !/^\s*(?:风格|避开)/.test(part) && /(?:不要|不用|不需要|无需|去掉|拒绝)[^、]{0,6}(?:吟唱|哼唱|人声)/.test(part));
const asksFolk = (brief) => asks(brief, /民谣|乡村|原声吉他|\bfolk\b|\bcountry\b|acoustic guitar/i);
// 提示词真的要无词人声（「No wordless vocals」不算）
const hasVoice = (prompt) => String(prompt ?? '').split(/[.!?\n]/).some((part) => /\bwordless\b/i.test(part) && !/\b(?:no|not|without|avoid)\b[^,;]*\bwordless\b/i.test(part));
// 提示词正面要了民谣这类用户不要的声音
const hasFolk = (prompt) => String(prompt ?? '').split(/[.!?\n]/).some((part) => /\b(?:folk|country|ukulele|acoustic strumming|strummed acoustic)\b/i.test(part) && !/\b(?:no|not|without|avoid(?:ing)?|never|exclude)\b/i.test(part));
// 没有模型时拼的草稿也守同样的默认
const draftLimits = (brief) => `${asksVoice(brief) ? 'Wordless vocals allowed, no lyrics.' : 'No vocals or lyrics.'}${asksFolk(brief) ? '' : ' No folk, country or acoustic strumming.'}`;

module.exports = { FUNCTIONS, TASTE, JUDGE, WRITE, RECIPES, VOICE, VOICE_RECIPE, asksVoice, refusesVoice, asksFolk, hasVoice, hasFolk, draftLimits };
