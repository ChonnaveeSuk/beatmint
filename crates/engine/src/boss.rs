//! Boss fights: a level's boss has hit points, every judged hit takes some off, and the
//! loudest stretch of the song is its rage phase. Everything here is integer-only or a
//! pure function of the samples, so the browser and the server always agree.

use crate::beatmap::{Beatmap, Difficulty};
use crate::judge::{Grade, Summary};

/// How long before the rage phase the player is warned.
pub const RAGE_WARNING_MS: u32 = 1500;

/// Hit points one hit of this grade takes off the boss: the grade's share of a Perfect.
/// A miss takes nothing; it is the boss's turn to attack.
pub fn hit_damage(grade: Grade) -> u32 {
    match grade {
        Grade::Perfect => 100,
        Grade::Great => 70,
        Grade::Good => 40,
        Grade::Miss => 0,
    }
}

/// Damage of a whole run, from its judged counts. Stray taps take points off the score but
/// never heal the boss.
pub fn damage(summary: &Summary) -> u32 {
    summary.perfect * hit_damage(Grade::Perfect)
        + summary.great * hit_damage(Grade::Great)
        + summary.good * hit_damage(Grade::Good)
}

/// Share of the damage of a flawless run, in percent, that one player must deal to win.
fn hp_percent(difficulty: Difficulty) -> u32 {
    match difficulty {
        Difficulty::Easy => 55,
        Difficulty::Normal => 65,
        Difficulty::Hard => 70,
    }
}

/// Hit points of a level's boss for one player. Never zero, so an empty chart cannot be won.
pub fn boss_hp(notes: usize, difficulty: Difficulty) -> u32 {
    let flawless = notes as u64 * u64::from(hit_damage(Grade::Perfect));
    (flawless * u64::from(hp_percent(difficulty)) / 100).clamp(1, u64::from(u32::MAX)) as u32
}

/// The boss of a beatmap as one player meets it.
pub fn solo_hp(beatmap: &Beatmap) -> u32 {
    boss_hp(beatmap.notes.len(), beatmap.difficulty)
}

/// True when this run dealt enough damage to bring the level's boss down.
pub fn defeated(beatmap: &Beatmap, summary: &Summary) -> bool {
    damage(summary) >= solo_hp(beatmap)
}

/// Length of the frames the loudness is measured in.
const FRAME_MS: f64 = 50.0;

/// The loudest stretch of `length_ms` that starts on `origin_ms + k * step_ms`, begins no
/// earlier than `earliest_ms` and ends by `latest_ms`. Loudness is mean signal power; of
/// equally loud stretches the first wins. None when no such stretch fits.
pub fn loudest_section(
    pcm: &[f32],
    sample_rate: u32,
    length_ms: f64,
    step_ms: f64,
    origin_ms: f64,
    earliest_ms: f64,
    latest_ms: f64,
) -> Option<(f64, f64)> {
    if !(length_ms > 0.0 && step_ms > 0.0) || latest_ms - earliest_ms < length_ms {
        return None;
    }
    let frame = ((f64::from(sample_rate) * FRAME_MS / 1000.0) as usize).max(1);
    // power[i] = total power of the first i frames.
    let mut power = Vec::with_capacity(pcm.len() / frame + 2);
    power.push(0f64);
    for chunk in pcm.chunks(frame) {
        let sum: f64 = chunk.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        power.push(power[power.len() - 1] + sum);
    }
    let frames = power.len() - 1;
    let at = |t_ms: f64| ((t_ms / FRAME_MS).round().max(0.0) as usize).min(frames);

    let mut slot = ((earliest_ms - origin_ms) / step_ms).ceil();
    let mut best: Option<(f64, f64)> = None;
    let mut best_power = f64::MIN;
    loop {
        let start = origin_ms + slot * step_ms;
        if start + length_ms > latest_ms + 1e-6 {
            break;
        }
        let (from, to) = (at(start), at(start + length_ms));
        if to > from {
            let mean = (power[to] - power[from]) / (to - from) as f64;
            if mean > best_power {
                best_power = mean;
                best = Some((start, start + length_ms));
            }
        }
        slot += 1.0;
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(perfect: u32, great: u32, good: u32, miss: u32, stray: u32) -> Summary {
        Summary {
            score: 0,
            max_combo: 0,
            accuracy_bp: 0,
            perfect,
            great,
            good,
            miss,
            stray,
            rank: 'D',
        }
    }

    #[test]
    fn a_perfect_hurts_more_than_a_great_and_a_great_more_than_a_good() {
        assert!(hit_damage(Grade::Perfect) > hit_damage(Grade::Great));
        assert!(hit_damage(Grade::Great) > hit_damage(Grade::Good));
        assert!(hit_damage(Grade::Good) > hit_damage(Grade::Miss));
        assert_eq!(hit_damage(Grade::Miss), 0);
    }

    #[test]
    fn damage_counts_hits_only() {
        assert_eq!(damage(&summary(3, 2, 1, 9, 9)), 300 + 140 + 40);
        assert_eq!(damage(&summary(0, 0, 0, 50, 200)), 0);
    }

    #[test]
    fn harder_levels_ask_for_a_larger_share_and_no_boss_has_zero_hp() {
        assert_eq!(boss_hp(100, Difficulty::Easy), 5500);
        assert_eq!(boss_hp(100, Difficulty::Normal), 6500);
        assert_eq!(boss_hp(100, Difficulty::Hard), 7000);
        assert_eq!(boss_hp(0, Difficulty::Normal), 1);
        assert_eq!(boss_hp(5000, Difficulty::Hard), 350_000);
    }

    #[test]
    fn the_loudest_stretch_is_found_on_the_step_grid_and_ties_go_to_the_first() {
        let rate = 1000;
        let mut pcm = vec![0.1f32; 60_000];
        for sample in &mut pcm[30_000..40_000] {
            *sample = 0.9;
        }
        let found = loudest_section(&pcm, rate, 8000.0, 500.0, 0.0, 5000.0, 58_000.0);
        let (start, end) = found.expect("a stretch fits");
        assert!((30_000.0..=32_000.0).contains(&start), "{start}");
        assert_eq!(end - start, 8000.0);

        let flat = vec![0.5f32; 60_000];
        let first = loudest_section(&flat, rate, 8000.0, 500.0, 250.0, 5000.0, 58_000.0);
        assert_eq!(first, Some((5250.0, 13_250.0)));

        assert_eq!(
            loudest_section(&flat, rate, 8000.0, 500.0, 0.0, 5000.0, 12_000.0),
            None
        );
    }
}
