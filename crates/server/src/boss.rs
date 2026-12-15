//! A level's boss: a name, a one-line personality and four spoken lines. Written once when
//! the level's song is made (by Claude, or from the built-in templates when Claude cannot
//! be used) and kept with the level, so every player of a level meets the same boss.
//!
//! Boss Rush: the boss has three forms that tell one story: its first form, the angry form it
//! comes back in after it is beaten, and its last. Each form has a name, a personality and
//! four lines of its own. Which form a raid fights follows the level's round on chain (see
//! [`form_of`]); a level made before there were forms gets the built-in later forms.

use serde::{Deserialize, Serialize};

/// Name length. The upper limit of each range here is counted in letters as a reader
/// counts them (`ai::letters`: a Thai consonant with its vowel and tone marks is one);
/// the lower limit, which only keeps out junk, is still counted in `char`s. The numbers
/// are the ones that used to be `char`s at both ends, so nothing that fitted before is
/// refused now, and Thai text has about a quarter more room at the top. See [`fits`].
pub const NAME_CHARS: std::ops::RangeInclusive<usize> = 2..=28;
pub const MAX_PERSONALITY_CHARS: usize = 80;
/// Spoken lines are as short as the announcer's.
pub const LINE_CHARS: std::ops::RangeInclusive<usize> = 4..=crate::providers::MAX_LINE_CHARS;

/// Whether a text is within a length range: at least `range.start()` `char`s and at most
/// `range.end()` letters.
pub fn fits(text: &str, range: &std::ops::RangeInclusive<usize>) -> bool {
    text.chars().count() >= *range.start() && crate::ai::letters(text) <= *range.end()
}

/// The four moments a boss speaks.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Line {
    /// The fight starts.
    Opening,
    /// Half of its hit points are gone.
    Half,
    /// The song ended and the boss still stands: it beat the players.
    Victory,
    /// Its hit points ran out.
    Defeat,
}

impl Line {
    pub const ALL: [Line; 4] = [Line::Opening, Line::Half, Line::Victory, Line::Defeat];

    pub fn slug(self) -> &'static str {
        match self {
            Line::Opening => "opening",
            Line::Half => "half",
            Line::Victory => "victory",
            Line::Defeat => "defeat",
        }
    }

    pub fn from_slug(slug: &str) -> Option<Line> {
        Line::ALL.into_iter().find(|line| line.slug() == slug)
    }

    /// `boss-opening.mp3` and so on: the name the first form's voice is stored and served under.
    pub fn file(self) -> String {
        voice_file(1, self)
    }

    pub fn from_file(file: &str) -> Option<Line> {
        match parse_voice_file(file)? {
            (1, line) => Some(line),
            _ => None,
        }
    }
}

/// How many forms a boss has: the first, the angry one and the last.
pub const FORMS: usize = 3;

/// The file a form's line is stored and served under: `boss-opening.mp3` for the first form
/// (as it always was), `boss2-opening.mp3` and `boss3-opening.mp3` for the later ones.
pub fn voice_file(form: usize, line: Line) -> String {
    match form {
        1 => format!("boss-{}.mp3", line.slug()),
        form => format!("boss{form}-{}.mp3", line.slug()),
    }
}

/// The form and line a voice file is for; None for any other name.
pub fn parse_voice_file(file: &str) -> Option<(usize, Line)> {
    let rest = file.strip_prefix("boss")?.strip_suffix(".mp3")?;
    let (form, slug) = rest.split_once('-')?;
    let form = match form {
        "" => 1,
        "2" => 2,
        "3" => 3,
        _ => return None,
    };
    Some((form, Line::from_slug(slug)?))
}

/// The form a raid fights at `tier` (1 to `tiers`) of a rush of `tiers` (BOSS_TIERS, 1 to 3).
/// The last tier is always the last form; with three tiers the angry form comes between.
pub fn form_of(tier: u64, tiers: u64) -> usize {
    match (tiers, tier) {
        (_, 1) => 1,
        (2, _) => 3,
        (_, 2) => 2,
        _ => 3,
    }
}

/// The forms a rush of `tiers` uses, in order.
pub fn forms_in_rush(tiers: u64) -> Vec<usize> {
    (1..=tiers.clamp(1, FORMS as u64))
        .map(|tier| form_of(tier, tiers))
        .collect()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Lines {
    pub opening: String,
    pub half: String,
    pub victory: String,
    pub defeat: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Boss {
    pub name: String,
    pub personality: String,
    pub lines: Lines,
    /// True when the boss comes from the built-in templates, not from the language model.
    #[serde(default)]
    pub fallback: bool,
    /// The lines that have a recorded voice.
    #[serde(default)]
    pub voiced: Vec<Line>,
    /// Its later forms, in order: the angry form it comes back in, then its last. Each is a
    /// boss with no forms of its own. Empty for a boss made before Boss Rush;
    /// [`Boss::with_forms`] gives such a boss the built-in ones.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forms: Vec<Boss>,
}

impl Boss {
    pub fn line(&self, line: Line) -> &str {
        match line {
            Line::Opening => &self.lines.opening,
            Line::Half => &self.lines.half,
            Line::Victory => &self.lines.victory,
            Line::Defeat => &self.lines.defeat,
        }
    }

    /// Form 1 is the boss itself, 2 and 3 its later forms. A form it does not have is the
    /// boss itself, so a fight always has someone to face.
    pub fn form(&self, form: usize) -> &Boss {
        match form {
            2 | 3 => self.forms.get(form - 2).unwrap_or(self),
            _ => self,
        }
    }

    pub fn form_mut(&mut self, form: usize) -> Option<&mut Boss> {
        match form {
            1 => Some(self),
            2 | 3 => self.forms.get_mut(form - 2),
            _ => None,
        }
    }

    /// The same boss with both later forms: the ones it has, and the built-in ones for any
    /// it lacks (a level made before Boss Rush, a form the language model got wrong).
    pub fn with_forms(mut self) -> Boss {
        let built_in = built_in_forms(&self);
        for form in built_in.into_iter().skip(self.forms.len()) {
            self.forms.push(form);
        }
        self.forms.truncate(FORMS - 1);
        self
    }
}

/// The built-in later forms, made from the first: its name with the form added when that
/// fits, and lines that suit any music.
pub fn built_in_forms(first: &Boss) -> Vec<Boss> {
    LATER_FORMS
        .iter()
        .map(|later| {
            let named = format!("{} {}", first.name, later.suffix);
            let [opening, half, victory, defeat] = later.lines;
            Boss {
                name: if fits(&named, &NAME_CHARS) {
                    named
                } else {
                    first.name.clone()
                },
                personality: later.personality.to_string(),
                lines: Lines {
                    opening: opening.to_string(),
                    half: half.to_string(),
                    victory: victory.to_string(),
                    defeat: defeat.to_string(),
                },
                fallback: true,
                voiced: Vec::new(),
                forms: Vec::new(),
            }
        })
        .collect()
}

struct LaterForm {
    suffix: &'static str,
    personality: &'static str,
    lines: [&'static str; 4],
}

/// The angry form and the last form of any built-in boss, and of a boss whose own later
/// forms could not be used.
const LATER_FORMS: [LaterForm; 2] = [
    LaterForm {
        suffix: "ร่างคลั่ง",
        personality: "กลับมาในร่างที่ใหญ่และโกรธกว่าเดิม ไม่ยอมแพ้ซ้ำสอง",
        lines: [
            "ข้ากลับมาแล้ว คราวนี้โกรธจริง นิ้วใครช้าเตรียมตัวไว้เลย",
            "ไม่จริงน่า ร่างนี้ก็ยังโดนตีจนเหลือครึ่งเดียวอีกแล้ว",
            "เห็นไหม ร่างคลั่งของข้าแรงเกินไป ไปซ้อมแล้วกลับมาใหม่นะ",
            "แพ้อีกแล้วเหรอ เก่งจริง ๆ แต่ข้ายังเหลือร่างสุดท้ายนะ",
        ],
    },
    LaterForm {
        suffix: "ร่างสุดท้าย",
        personality: "ร่างสุดท้ายที่สวมมงกุฎ ทุ่มพลังทั้งหมดที่มีเพื่อชนะ",
        lines: [
            "นี่คือร่างสุดท้ายของข้า มาดูกันว่าคอมโบพวกเจ้าจะยาวแค่ไหน",
            "มงกุฎข้าเริ่มเอียงแล้ว พวกเจ้ามาไกลกว่าที่ข้าคิดเยอะเลย",
            "มงกุฎยังอยู่บนหัวข้า รอบหน้าลองมาใหม่ได้เสมอนะ",
            "ยอมแล้วจริง ๆ ทั้งห้องชนะครบทุกร่าง เก่งที่สุดเลย",
        ],
    },
];

/// Words a boss never says. A model's boss that has one is dropped for a built-in boss.
const RUDE: [&str; 13] = [
    // Both Hy4 models named a boss with this on 15 Dec 2026.
    "จิ๋ม",
    "ควย",
    "เหี้ย",
    "เย็ด",
    "สัส",
    "อีดอก",
    "แม่ง",
    "ไอ้สัตว์",
    "ระยำ",
    "fuck",
    "shit",
    "bitch",
    "asshole",
];

fn tidy(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|c| c == '"' || c == '“' || c == '”')
        .to_string()
}

/// What a model wrote, tidied and checked: whitespace collapsed, lengths within bounds, no
/// rude words. The error says what does not fit.
pub fn checked(
    name: &str,
    personality: &str,
    opening: &str,
    half: &str,
    victory: &str,
    defeat: &str,
) -> Result<Boss, String> {
    let boss = Boss {
        name: tidy(name),
        personality: tidy(personality),
        lines: Lines {
            opening: tidy(opening),
            half: tidy(half),
            victory: tidy(victory),
            defeat: tidy(defeat),
        },
        fallback: false,
        voiced: Vec::new(),
        forms: Vec::new(),
    };
    let length = crate::ai::letters(&boss.name);
    if !fits(&boss.name, &NAME_CHARS) {
        return Err(format!("the name has {length} letters"));
    }
    let length = crate::ai::letters(&boss.personality);
    if !fits(&boss.personality, &(1..=MAX_PERSONALITY_CHARS)) {
        return Err(format!("the personality has {length} letters"));
    }
    for line in Line::ALL {
        let length = crate::ai::letters(boss.line(line));
        if !fits(boss.line(line), &LINE_CHARS) {
            return Err(format!("the {} line has {length} letters", line.slug()));
        }
    }
    let everything = [
        boss.name.as_str(),
        boss.personality.as_str(),
        boss.lines.opening.as_str(),
        boss.lines.half.as_str(),
        boss.lines.victory.as_str(),
        boss.lines.defeat.as_str(),
    ]
    .join(" ")
    .to_lowercase();
    if let Some(word) = RUDE.iter().find(|word| everything.contains(**word)) {
        return Err(format!("it has a word a boss never says ({word})"));
    }
    Ok(boss)
}

struct Template {
    /// Any of these in the prompt or title (lower case) picks the template.
    words: &'static [&'static str],
    names: [&'static str; 2],
    personality: &'static str,
    lines: [&'static str; 4],
}

/// One boss per kind of music; the last one is for music it does not recognise.
const TEMPLATES: [Template; 8] = [
    Template {
        words: &[
            "rock",
            "metal",
            "punk",
            "guitar",
            "ร็อก",
            "ร็อค",
            "เมทัล",
            "กีตาร์",
        ],
        names: ["จอมริฟฟ์สายขาด", "ราชาแอมป์ระเบิด"],
        personality: "ร็อกเกอร์เสียงดังที่เชื่อว่าทุกปัญหาแก้ได้ด้วยการเร่งวอลุ่ม",
        lines: [
            "เสียบแจ็กแล้ว ใครนิ้วไม่ถึงระวังโดนริฟฟ์กระแทกนะ",
            "โอ๊ย สายขาดไปครึ่งหนึ่งแล้ว เล่นแรงไปไหมเนี่ย",
            "อังกอร์ไม่ต้องขอ เพลงนี้ข้าเอาอยู่ ไปซ้อมนิ้วมาใหม่นะ",
            "แอมป์ดับแล้ว ยอมก็ได้ นิ้วพวกเจ้าร็อกกว่าข้าอีก",
        ],
    },
    Template {
        words: &[
            "edm",
            "techno",
            "house",
            "trance",
            "synth",
            "electro",
            "dubstep",
            "rave",
            "bass",
            "drum and bass",
            "dnb",
            "อีดีเอ็ม",
            "เทคโน",
            "ซินธ์",
            "อิเล็ก",
        ],
        names: ["ดีเจเบสล้นลำโพง", "เจ้าซินธ์ไฟกะพริบ"],
        personality: "ดีเจหุ่นยนต์ที่หลงใหลการดรอปเบสจนลำโพงสั่น",
        lines: [
            "ระบบพร้อม เบสพร้อม ส่วนนิ้วของเจ้าพร้อมหรือยัง",
            "แบตเหลือครึ่งเดียวแล้ว ใครแอบเร่งจังหวะใส่ข้าเนี่ย",
            "ดรอปนี้ข้าชนะ กลับไปชาร์จนิ้วแล้วมาใหม่นะ",
            "ระบบล่มแล้ว ขอปิดเครื่องก่อน จังหวะพวกเจ้าแม่นเกินไป",
        ],
    },
    Template {
        words: &[
            "hip hop",
            "hiphop",
            "hip-hop",
            "rap",
            "trap",
            "boom bap",
            "ฮิปฮอป",
            "แร็ป",
            "แร็พ",
        ],
        names: ["เอ็มซีไมค์หลุดมือ", "เจ้าพ่อบีตหนักหัว"],
        personality: "แร็ปเปอร์ขี้อวดที่ชอบท้าประชันจังหวะกับทุกคน",
        lines: [
            "โย่ ขึ้นเวทีมาแล้วอย่าให้จังหวะหลุดนะ ข้าจับตาอยู่",
            "เฮ้ย โฟลว์ข้าสะดุดไปครึ่งหนึ่งแล้ว นิ้วไวใช่เล่นนะ",
            "ไมค์ยังอยู่ในมือข้า รอบนี้ข้าชนะ ไปฝึกโฟลว์มาใหม่",
            "ยอมวางไมค์เลย จังหวะพวกเจ้าเฉียบกว่าไรม์ของข้าอีก",
        ],
    },
    Template {
        words: &[
            "ลูกทุ่ง",
            "หมอลำ",
            "อีสาน",
            "พิณ",
            "แคน",
            "luk thung",
            "luktung",
            "mor lam",
            "molam",
            "isan",
        ],
        names: ["พ่อใหญ่พิณไฟฟ้า", "ขุนแคนม่วนคัก"],
        personality: "หมอลำอารมณ์ดีที่ชวนทุกคนม่วนไปด้วยกันแต่ไม่ยอมแพ้ใคร",
        lines: [
            "มาเด้อ ลายพิณมาแล้ว ไผนิ้วบ่ไวระวังตามบ่ทันเด้อ",
            "โอ๊ยน้อ แฮงเหลือเคิ่งเดียวแล้ว นิ้วไวแท้น้อพวกนี้",
            "ม่วนหลายแต่รอบนี้ข้อยชนะเด้อ ไปซ้อมแล้วมาใหม่",
            "ยอมแล้วเด้อ ม่วนคักอีหลี นิ้วพวกเจ้าเก่งกว่าลายพิณข้อยอีก",
        ],
    },
    Template {
        words: &[
            "jazz",
            "lofi",
            "lo-fi",
            "chill",
            "bossa",
            "blues",
            "soul",
            "piano",
            "แจ๊ส",
            "ชิล",
            "โลไฟ",
            "เปียโน",
            "บลูส์",
        ],
        names: ["คุณชายแซ็กง่วงนอน", "เจ้าเปียโนชิลเกิน"],
        personality: "นักดนตรีสุดชิลที่พูดช้าแต่เล่นไม่เคยพลาดสักโน้ต",
        lines: [
            "ใจเย็น ๆ ค่อย ๆ เล่นไป แต่อย่าหลุดจังหวะให้ข้าเห็นนะ",
            "อืม แรงข้าหายไปครึ่งหนึ่งแล้ว เริ่มไม่ชิลแล้วสิ",
            "เพลงจบแล้วข้ายังสบายดี ไปจิบกาแฟแล้วค่อยมาใหม่นะ",
            "ยอมก็ได้ จังหวะพวกเจ้านุ่มกว่าที่ข้าคิดไว้เยอะเลย",
        ],
    },
    Template {
        words: &[
            "pop",
            "k-pop",
            "kpop",
            "t-pop",
            "idol",
            "dance",
            "disco",
            "funk",
            "ป๊อป",
            "ป็อป",
            "ไอดอล",
            "เต้น",
            "ดิสโก้",
        ],
        names: ["ไอดอลแสงแฟลช", "เจ้าหญิงท่อนฮุกติดหู"],
        personality: "ไอดอลสดใสที่มั่นใจว่าท่อนฮุกของตัวเองไม่มีใครตามทัน",
        lines: [
            "ไฟเวทีเปิดแล้ว ตามจังหวะท่อนฮุกของฉันให้ทันนะ",
            "ว้าย พลังเหลือครึ่งเดียวแล้ว แฟนคลับช่วยด้วย",
            "โชว์นี้ฉันชนะนะ กลับไปซ้อมเต้นนิ้วแล้วมาใหม่",
            "ยอมแล้วจ้า นิ้วพวกเธอเป๊ะกว่าท่าเต้นของฉันอีก",
        ],
    },
    Template {
        words: &[
            "orchestra",
            "orchestral",
            "classical",
            "epic",
            "cinematic",
            "violin",
            "symphony",
            "ออร์เคสตรา",
            "คลาสสิก",
            "ไวโอลิน",
            "ซิมโฟนี",
            "อลังการ",
        ],
        names: ["วาทยกรไม้บาตองหัก", "ท่านเคานต์ซิมโฟนี"],
        personality: "วาทยกรเจ้าระเบียบที่ทนเห็นโน้ตหลุดแม้แต่ตัวเดียวไม่ได้",
        lines: [
            "ทุกคนประจำที่ ใครเล่นหลุดจังหวะ ข้าจะเคาะไม้ใส่ทันที",
            "วงของข้าหายไปครึ่งหนึ่งแล้ว ใครอนุญาตให้เล่นเก่งขนาดนี้",
            "การแสดงจบลงแล้ว และข้ายังยืนอยู่ ไปซ้อมมาใหม่นะ",
            "ข้าขอโค้งคำนับ จังหวะของพวกเจ้าไร้ที่ติจริง ๆ",
        ],
    },
    Template {
        words: &[],
        names: ["เจ้าจังหวะตาโต", "นายบีตขี้แกล้ง"],
        personality: "ตัวป่วนประจำตู้เกมที่ชอบแกล้งให้คนกดพลาด",
        lines: [
            "มาแล้วเหรอ ลองดูสิว่านิ้วเจ้าจะตามจังหวะข้าทันไหม",
            "โอ๊ย พลังหายไปครึ่งหนึ่งแล้ว เบามือหน่อยได้ไหม",
            "ฮ่า ๆ รอบนี้ข้าชนะ ซ้อมนิ้วแล้วกลับมาแก้มือนะ",
            "ยอมแล้ว ๆ นิ้วพวกเจ้าไวเกินไป ข้าขอกลับไปซ้อมก่อน",
        ],
    },
];

/// A small stable number from text, to pick between a template's names.
fn pick(text: &str) -> usize {
    text.bytes().fold(2_166_136_261u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(16_777_619)
    }) as usize
}

/// The built-in boss for a level, chosen by the kind of music its prompt or title names,
/// with the built-in later forms. The same text always gets the same boss.
pub fn fallback(prompt: &str, title: &str) -> Boss {
    let text = format!("{prompt} {title}").to_lowercase();
    let template = TEMPLATES
        .iter()
        .find(|template| template.words.iter().any(|word| text.contains(word)))
        .unwrap_or(&TEMPLATES[TEMPLATES.len() - 1]);
    let [opening, half, victory, defeat] = template.lines;
    Boss {
        name: template.names[pick(&text) % 2].to_string(),
        personality: template.personality.to_string(),
        lines: Lines {
            opening: opening.to_string(),
            half: half.to_string(),
            victory: victory.to_string(),
            defeat: defeat.to_string(),
        },
        fallback: true,
        voiced: Vec::new(),
        forms: Vec::new(),
    }
    .with_forms()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_built_in_boss_passes_the_checks_a_models_boss_must_pass() {
        for template in &TEMPLATES {
            for name in template.names {
                let [opening, half, victory, defeat] = template.lines;
                let boss = checked(name, template.personality, opening, half, victory, defeat)
                    .unwrap_or_else(|e| panic!("{name}: {e}"));
                for line in Line::ALL {
                    assert!(
                        !boss.line(line).chars().any(|c| c.is_ascii_digit()),
                        "{name}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_built_in_boss_follows_the_kind_of_music_and_is_always_the_same() {
        assert_eq!(
            fallback("heavy metal guitar solo", "x").personality,
            TEMPLATES[0].personality
        );
        assert_eq!(
            fallback("หมอลำซิ่งมันส์ ๆ", "x").personality,
            TEMPLATES[3].personality
        );
        assert_eq!(
            fallback("", "Synthwave Night Drive").personality,
            TEMPLATES[1].personality
        );
        let unknown = fallback("เพลงอะไรก็ได้", "ด่านหนึ่ง");
        assert_eq!(unknown.personality, TEMPLATES[7].personality);
        assert!(unknown.fallback && unknown.voiced.is_empty());
        assert_eq!(unknown, fallback("เพลงอะไรก็ได้", "ด่านหนึ่ง"));
    }

    #[test]
    fn a_models_boss_is_tidied_and_one_that_does_not_fit_is_refused() {
        let line = "ลองดูสิว่าจะตามทันไหม";
        let boss = checked("  เจ้า\nบีต ", " \"ขี้แกล้ง\" ", line, line, line, line).unwrap();
        assert_eq!(boss.name, "เจ้า บีต");
        assert_eq!(boss.personality, "ขี้แกล้ง");
        assert!(!boss.fallback);

        assert!(checked("ก", "ขี้แกล้ง", line, line, line, line).is_err());
        assert!(checked(&"ก".repeat(29), "ขี้แกล้ง", line, line, line, line).is_err());
        assert!(checked("เจ้าบีต", "", line, line, line, line).is_err());
        assert!(checked("เจ้าบีต", "ขี้แกล้ง", line, "อ๋อ", line, line).is_err());
        assert!(checked("เจ้าบีต", "ขี้แกล้ง", line, line, &"ย".repeat(91), line).is_err());
        // Lengths are counted in letters, not chars: a Thai letter with a vowel above and a
        // tone mark is one. 28 such letters are 84 chars and a fine name; 29 are too many.
        assert_eq!(crate::ai::letters("ที่"), 1);
        assert!(checked(&"ที่".repeat(28), "ขี้แกล้ง", line, line, line, line).is_ok());
        let long = checked(&"ที่".repeat(29), "ขี้แกล้ง", line, line, line, line);
        assert_eq!(long.unwrap_err(), "the name has 29 letters");
        assert!(checked("เจ้าบีต", &"ขี้".repeat(80), line, line, line, line).is_ok());
        assert!(checked("เจ้าบีต", &"ขี้".repeat(81), line, line, line, line).is_err());
        assert!(checked("เจ้าบีต", "ขี้แกล้ง", &"นี้".repeat(90), line, line, line).is_ok());
        assert!(checked("เจ้าบีต", "ขี้แกล้ง", &"นี้".repeat(91), line, line, line).is_err());
        let rude = checked("เจ้าบีต", "ขี้แกล้ง", line, line, line, "ไอ้เหี้ยนี่เก่งจัง");
        assert!(rude.unwrap_err().contains("never says"));
    }

    #[test]
    fn voice_file_names_round_trip_and_nothing_else_parses() {
        for line in Line::ALL {
            assert_eq!(Line::from_file(&line.file()), Some(line));
        }
        assert_eq!(Line::Opening.file(), "boss-opening.mp3");
        for name in ["boss-.mp3", "boss-opening", "opening.mp3", "boss-../x.mp3"] {
            assert_eq!(Line::from_file(name), None, "{name}");
        }
        // The later forms have files of their own; the first form's names are unchanged.
        for form in 1..=FORMS {
            for line in Line::ALL {
                assert_eq!(
                    parse_voice_file(&voice_file(form, line)),
                    Some((form, line))
                );
            }
        }
        assert_eq!(voice_file(3, Line::Defeat), "boss3-defeat.mp3");
        assert_eq!(
            Line::from_file("boss2-opening.mp3"),
            None,
            "not the first form"
        );
        for name in [
            "boss1-opening.mp3",
            "boss4-opening.mp3",
            "boss02-opening.mp3",
            "boss2-.mp3",
            "boss2opening.mp3",
            "boss2-../x.mp3",
        ] {
            assert_eq!(parse_voice_file(name), None, "{name}");
        }
    }

    #[test]
    fn the_forms_follow_the_tiers_and_the_last_tier_is_always_the_last_form() {
        let three: Vec<usize> = (1..=3).map(|tier| form_of(tier, 3)).collect();
        assert_eq!(three, [1, 2, 3]);
        assert_eq!([form_of(1, 2), form_of(2, 2)], [1, 3]);
        assert_eq!(form_of(1, 1), 1);
        assert_eq!(forms_in_rush(3), [1, 2, 3]);
        assert_eq!(forms_in_rush(2), [1, 3]);
        assert_eq!(forms_in_rush(1), [1]);
    }

    #[test]
    fn every_built_in_later_form_passes_the_checks_and_keeps_the_first_forms_name() {
        for template in &TEMPLATES {
            for name in template.names {
                let first = fallback("", name);
                let first = Boss {
                    name: name.to_string(),
                    ..first
                };
                for later in built_in_forms(&first) {
                    let checked = checked(
                        &later.name,
                        &later.personality,
                        &later.lines.opening,
                        &later.lines.half,
                        &later.lines.victory,
                        &later.lines.defeat,
                    )
                    .unwrap_or_else(|e| panic!("{}: {e}", later.name));
                    assert!(checked.name.starts_with(name), "{}", checked.name);
                    assert!(later.fallback && later.forms.is_empty());
                    for line in Line::ALL {
                        assert!(!later.line(line).chars().any(|c| c.is_ascii_digit()));
                    }
                }
            }
        }
        // A name too long to take the form's word keeps the name alone.
        let line = "ลองดูสิว่าจะตามทันไหม";
        let long = checked(&"ก".repeat(26), "ขี้แกล้ง", line, line, line, line).unwrap();
        assert!(
            built_in_forms(&long)
                .iter()
                .all(|form| form.name == long.name)
        );
    }

    #[test]
    fn a_boss_from_before_boss_rush_reads_and_gets_the_built_in_forms() {
        // meta.json of a level stored before there were forms.
        let old = r#"{"name":"เจ้าบีต","personality":"ขี้แกล้ง","lines":{"opening":"มาเลย ลองดู","half":"โอ๊ย ครึ่งแล้ว","victory":"ข้าชนะ ไว้มาใหม่","defeat":"ยอมแล้ว เก่งมาก"},"fallback":false,"voiced":["opening"]}"#;
        let boss: Boss = serde_json::from_str(old).unwrap();
        assert!(boss.forms.is_empty());
        assert_eq!(boss.form(2), &boss, "a missing form is the boss itself");
        let full = boss.clone().with_forms();
        assert_eq!(full.forms.len(), 2);
        assert_eq!(
            full.form(1).voiced,
            [Line::Opening],
            "the first form is kept as it was"
        );
        assert_eq!(full.form(2).name, "เจ้าบีต ร่างคลั่ง");
        assert_eq!(full.form(3).name, "เจ้าบีต ร่างสุดท้าย");
        assert!(full.form(3).voiced.is_empty());
        // A boss without forms is written exactly as before.
        assert!(!serde_json::to_string(&boss).unwrap().contains("forms"));
        // A boss with forms of its own keeps them.
        let mut own = full.clone();
        own.forms[0].name = "ของจริง".into();
        own.forms.truncate(1);
        let filled = own.with_forms();
        assert_eq!(filled.form(2).name, "ของจริง");
        assert_eq!(filled.form(3).name, "เจ้าบีต ร่างสุดท้าย");
    }
}
