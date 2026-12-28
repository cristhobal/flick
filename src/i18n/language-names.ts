// The names of the languages films come in, as Intl.DisplayNames gives them (made with it).
// Written down because starting Intl.DisplayNames took the TV box 120 ms, in the middle of
// opening the first title's page. Any other language still goes through it.
import type { Lang } from "@/i18n/translations"

const CODES = "ar bg bn ca cn cs da de el en es et eu fa fi fil fr gl he hi hr hu id is it ja ko la lt lv ml mn mr ms nb nl no pa pl pt ro ru sk sl sq sr sv sw ta te th tl tr uk ur uz vi wo xx yo zh zu".split(" ")

const NAMES: Record<Lang, string> = {
  en: "Arabic|Bulgarian|Bangla|Catalan||Czech|Danish|German|Greek|English|Spanish|Estonian|Basque|Persian|Finnish|Filipino|French|Galician|Hebrew|Hindi|Croatian|Hungarian|Indonesian|Icelandic|Italian|Japanese|Korean|Latin|Lithuanian|Latvian|Malayalam|Mongolian|Marathi|Malay|Norwegian Bokmål|Dutch|Norwegian|Punjabi|Polish|Portuguese|Romanian|Russian|Slovak|Slovenian|Albanian|Serbian|Swedish|Swahili|Tamil|Telugu|Thai|Filipino|Turkish|Ukrainian|Urdu|Uzbek|Vietnamese|Wolof||Yoruba|Chinese|Zulu",
  es: "árabe|búlgaro|bengalí|catalán||checo|danés|alemán|griego|inglés|español|estonio|euskera|persa|finés|filipino|francés|gallego|hebreo|hindi|croata|húngaro|indonesio|islandés|italiano|japonés|coreano|latín|lituano|letón|malabar|mongol|maratí|malayo|noruego bokmal|neerlandés|noruego|punyabí|polaco|portugués|rumano|ruso|eslovaco|esloveno|albanés|serbio|sueco|suajili|tamil|telugu|tailandés|filipino|turco|ucraniano|urdu|uzbeko|vietnamita|wólof||yoruba|chino|zulú",
  fr: "arabe|bulgare|bengali|catalan||tchèque|danois|allemand|grec|anglais|espagnol|estonien|basque|persan|finnois|filipino|français|galicien|hébreu|hindi|croate|hongrois|indonésien|islandais|italien|japonais|coréen|latin|lituanien|letton|malayalam|mongol|marathi|malais|norvégien bokmål|néerlandais|norvégien|pendjabi|polonais|portugais|roumain|russe|slovaque|slovène|albanais|serbe|suédois|swahili|tamoul|télougou|thaï|filipino|turc|ukrainien|ourdou|ouzbek|vietnamien|wolof||yoruba|chinois|zoulou",
  hi: "अरबी|बुल्गारियाई|बंगाली|कातालान||चेक|डेनिश|जर्मन|यूनानी|अंग्रेज़ी|स्पेनिश|एस्टोनियाई|बास्क|फ़ारसी|फ़िनिश|फ़िलिपीनो|फ़्रेंच|गैलिशियन|हिब्रू|हिन्दी|क्रोएशियाई|हंगेरियाई|इंडोनेशियाई|आइसलैंडिक|इतालवी|जापानी|कोरियाई|लैटिन|लिथुआनियाई|लातवियाई|मलयालम|मंगोलियाई|मराठी|मलय|नॉर्वेजियाई बोकमाल|डच|नॉर्वेजियाई|पंजाबी|पोलिश|पुर्तगाली|रोमानियाई|रूसी|स्लोवाक|स्लोवेनियाई|अल्बानियाई|सर्बियाई|स्वीडिश|स्वाहिली|तमिल|तेलुगू|थाई|फ़िलिपीनो|तुर्की|यूक्रेनियाई|उर्दू|उज़्बेक|वियतनामी|वोलोफ़||योरूबा|चीनी|ज़ुलू",
  zh: "阿拉伯语|保加利亚语|孟加拉语|加泰罗尼亚语||捷克语|丹麦语|德语|希腊语|英语|西班牙语|爱沙尼亚语|巴斯克语|波斯语|芬兰语|菲律宾语|法语|加利西亚语|希伯来语|印地语|克罗地亚语|匈牙利语|印度尼西亚语|冰岛语|意大利语|日语|韩语|拉丁语|立陶宛语|拉脱维亚语|马拉雅拉姆语|蒙古语|马拉地语|马来语|书面挪威语|荷兰语|挪威语|旁遮普语|波兰语|葡萄牙语|罗马尼亚语|俄语|斯洛伐克语|斯洛文尼亚语|阿尔巴尼亚语|塞尔维亚语|瑞典语|斯瓦希里语|泰米尔语|泰卢固语|泰语|菲律宾语|土耳其语|乌克兰语|乌尔都语|乌兹别克语|越南语|沃洛夫语||约鲁巴语|中文|祖鲁语",
}

let table: { lang: Lang; names: Map<string, string> } | null = null

/** "es" → "español"; undefined when it isn't in the list. */
export function languageName(code: string, lang: Lang): string | undefined {
  if (table?.lang !== lang) table = { lang, names: new Map(NAMES[lang].split("|").map((name, i) => [CODES[i], name])) }
  return table.names.get(code) || undefined
}
