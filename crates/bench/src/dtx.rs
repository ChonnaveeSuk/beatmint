//! Minimal DTXMania chart reader: just enough to get drum hit times, tempo, and where the
//! backing track starts.
//!
//! Format notes (DTX is a BMS descendant):
//! - `#MMMCC: data` puts objects in measure `MMM` on channel `CC`. `data` is a run of
//!   two-character objects spread evenly over the measure; `00` is a rest.
//! - Channel `01` plays a `#WAVzz` file (the backing track). `02` sets the measure length
//!   as a multiple of 4/4 and stays in force until changed. `03` sets the tempo to a hex
//!   value, `08` to a `#BPMzz` entry. `11`–`1C` are the drum pads.

use std::collections::BTreeMap;

const BGM_CHANNEL: u8 = 0x01;
const BAR_LENGTH_CHANNEL: u8 = 0x02;
const BPM_HEX_CHANNEL: u8 = 0x03;
const BPM_TABLE_CHANNEL: u8 = 0x08;
const DRUM_CHANNELS: std::ops::RangeInclusive<u8> = 0x11..=0x1C;

#[derive(Debug, Default)]
pub struct Chart {
    /// Drum hit times in seconds from the start of the chart, sorted. Simultaneous pads appear once each.
    pub drum_times_s: Vec<f64>,
    /// Backing-track chips: (start time in seconds, file name as written in the chart).
    pub bgm: Vec<(f64, String)>,
    /// Tempo that covers the most chart time between the first and last drum hit.
    pub main_bpm: f64,
    /// Number of distinct tempos used while drums are playing.
    pub tempo_count: usize,
}

struct Object {
    measure: u32,
    /// Position inside the measure, 0..1.
    position: f64,
    channel: u8,
    value: String,
}

fn base36(text: &str) -> Option<u32> {
    u32::from_str_radix(text, 36).ok()
}

/// Splits `#KEY: value` / `#KEY value` and strips `;` comments.
fn split_line(line: &str) -> Option<(String, &str)> {
    let line = line.split(';').next()?.trim();
    let body = line.strip_prefix('#')?;
    let end = body
        .find(|c: char| c == ':' || c.is_whitespace())
        .unwrap_or(body.len());
    let value = body[end..]
        .trim_start_matches(|c: char| c == ':' || c.is_whitespace())
        .trim();
    Some((body[..end].to_ascii_uppercase(), value))
}

/// `MMMCC` → (measure, channel). The first measure digit may be a letter for measures past 999.
fn measure_and_channel(key: &str) -> Option<(u32, u8)> {
    let bytes = key.as_bytes();
    if bytes.len() != 5 || !bytes[1].is_ascii_digit() || !bytes[2].is_ascii_digit() {
        return None;
    }
    let hundreds = base36(&key[..1])?;
    let rest: u32 = key[1..3].parse().ok()?;
    let channel = u8::from_str_radix(&key[3..], 16).ok()?;
    Some((hundreds * 100 + rest, channel))
}

pub fn parse(text: &str) -> Chart {
    let mut initial_bpm = 120.0;
    let mut base_bpm = 0.0;
    let mut bpm_table: BTreeMap<u32, f64> = BTreeMap::new();
    let mut wav_table: BTreeMap<u32, String> = BTreeMap::new();
    let mut bar_lengths: BTreeMap<u32, f64> = BTreeMap::new();
    let mut objects: Vec<Object> = Vec::new();

    for line in text.lines() {
        let Some((key, value)) = split_line(line) else {
            continue;
        };
        if let Some((measure, channel)) = measure_and_channel(&key) {
            if channel == BAR_LENGTH_CHANNEL {
                if let Ok(length) = value.parse::<f64>()
                    && length > 0.0
                {
                    bar_lengths.insert(measure, length);
                }
                continue;
            }
            let data: Vec<char> = value
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .collect();
            let slots = data.len() / 2;
            for (slot, pair) in data.as_chunks::<2>().0.iter().enumerate() {
                let value: String = pair.iter().collect();
                if value != "00" {
                    objects.push(Object {
                        measure,
                        position: slot as f64 / slots as f64,
                        channel,
                        value,
                    });
                }
            }
        } else if key == "BPM" {
            initial_bpm = value.parse().unwrap_or(initial_bpm);
        } else if key == "BASEBPM" {
            base_bpm = value.parse().unwrap_or(0.0);
        } else if let Some(id) = key.strip_prefix("BPM").and_then(base36) {
            if let Ok(bpm) = value.parse() {
                bpm_table.insert(id, bpm);
            }
        } else if let Some(id) = key.strip_prefix("WAV").and_then(base36) {
            wav_table.insert(id, value.to_string());
        }
    }

    // Tempo changes must be applied before other objects at the same position.
    let is_tempo = |o: &Object| o.channel == BPM_HEX_CHANNEL || o.channel == BPM_TABLE_CHANNEL;
    objects.sort_by(|a, b| {
        (a.measure, a.position)
            .partial_cmp(&(b.measure, b.position))
            .unwrap()
            .then(is_tempo(b).cmp(&is_tempo(a)))
    });

    let mut chart = Chart::default();
    let mut bpm: f64 = initial_bpm;
    let mut bar_length = 1.0;
    let mut measure = 0u32;
    // (time, bpm) at every point the tempo is set, to find the main tempo afterwards.
    let mut tempo_marks: Vec<(f64, f64)> = vec![(0.0, bpm)];
    let mut cursor = (0.0f64, 0.0f64); // (position in measure, time) of the last processed point

    let mut index = 0;
    while index < objects.len() {
        // Close out measures up to the one this object is in.
        while measure < objects[index].measure {
            bar_length = bar_lengths.get(&measure).copied().unwrap_or(bar_length);
            cursor = (
                0.0,
                cursor.1 + (1.0 - cursor.0) * 4.0 * bar_length * 60.0 / bpm,
            );
            measure += 1;
        }
        bar_length = bar_lengths.get(&measure).copied().unwrap_or(bar_length);

        let object = &objects[index];
        let time = cursor.1 + (object.position - cursor.0) * 4.0 * bar_length * 60.0 / bpm;
        cursor = (object.position, time);

        match object.channel {
            BPM_HEX_CHANNEL => {
                if let Ok(value) = u32::from_str_radix(&object.value, 16) {
                    bpm = f64::from(value) + base_bpm;
                    tempo_marks.push((time, bpm));
                }
            }
            BPM_TABLE_CHANNEL => {
                if let Some(value) = base36(&object.value).and_then(|id| bpm_table.get(&id)) {
                    bpm = value + base_bpm;
                    tempo_marks.push((time, bpm));
                }
            }
            BGM_CHANNEL => {
                if let Some(file) = base36(&object.value).and_then(|id| wav_table.get(&id)) {
                    chart.bgm.push((time, file.clone()));
                }
            }
            channel if DRUM_CHANNELS.contains(&channel) => chart.drum_times_s.push(time),
            _ => {}
        }
        index += 1;
    }

    chart.drum_times_s.sort_by(f64::total_cmp);
    (chart.main_bpm, chart.tempo_count) = main_tempo(&tempo_marks, &chart.drum_times_s);
    chart
}

/// The tempo in force for the longest total time between the first and last drum hit.
fn main_tempo(marks: &[(f64, f64)], drums: &[f64]) -> (f64, usize) {
    let (Some(&first), Some(&last)) = (drums.first(), drums.last()) else {
        return (marks.last().map_or(0.0, |m| m.1), 0);
    };
    let mut time_at: Vec<(f64, f64)> = Vec::new(); // (bpm, seconds)
    for (i, &(start, bpm)) in marks.iter().enumerate() {
        let end = marks.get(i + 1).map_or(f64::MAX, |m| m.0);
        let seconds = end.min(last) - start.max(first);
        if seconds <= 0.0 && !(first == last && start <= first && first < end) {
            continue;
        }
        match time_at.iter_mut().find(|(b, _)| (*b - bpm).abs() < 1e-6) {
            Some(entry) => entry.1 += seconds,
            None => time_at.push((bpm, seconds)),
        }
    }
    let main = time_at
        .iter()
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map_or(0.0, |e| e.0);
    (main, time_at.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn places_drum_chips_evenly_inside_measures() {
        // 120 BPM: a 4/4 measure lasts 2 s.
        let chart = parse("#BPM: 120\n#00013: 01000100\n#00112: 0001\n");
        assert_eq!(chart.drum_times_s.len(), 3);
        assert!(close(chart.drum_times_s[0], 0.0));
        assert!(close(chart.drum_times_s[1], 1.0));
        assert!(close(chart.drum_times_s[2], 3.0));
        assert!(close(chart.main_bpm, 120.0));
        assert_eq!(chart.tempo_count, 1);
    }

    #[test]
    fn accepts_space_separator_comments_and_lowercase() {
        let chart = parse("; a comment\n#bpm 60 ; slow\n#00011 0101 ; hats\nnot a command\n");
        assert_eq!(chart.drum_times_s.len(), 2);
        assert!(close(chart.drum_times_s[1], 2.0));
    }

    #[test]
    fn ignores_non_drum_channels() {
        let chart =
            parse("#BPM: 120\n#00011: 01\n#00021: 01\n#00061: 01\n#000A0: 01\n#00053: 01\n");
        assert_eq!(chart.drum_times_s.len(), 1);
    }

    #[test]
    fn bar_length_changes_persist_until_changed_again() {
        // Measure 1 onward is 3/4 (1.5 s at 120 BPM); measure 3 returns to 4/4.
        let chart = parse(
            "#BPM: 120\n#00102: 0.75\n#00302: 1\n#00013: 01\n#00113: 01\n#00213: 01\n#00313: 01\n#00413: 01\n",
        );
        let expected = [0.0, 2.0, 3.5, 5.0, 7.0];
        for (got, want) in chart.drum_times_s.iter().zip(expected) {
            assert!(close(*got, want), "got {got}, want {want}");
        }
    }

    #[test]
    fn tempo_changes_from_both_channels_apply_mid_measure() {
        // 120 BPM for half of measure 0 (1 s), then 240 via hex F0 (0.5 s for the other half).
        // Measure 1 switches to #BPM01 = 60 at its start: 4 s long.
        let text = "#BPM: 120\n#BPM01: 60\n#00003: 00F0\n#00013: 0101\n#00108: 01\n#00113: 0101\n#00213: 01\n";
        let chart = parse(text);
        let expected = [0.0, 1.0, 1.5, 3.5, 5.5];
        assert_eq!(chart.drum_times_s.len(), expected.len());
        for (got, want) in chart.drum_times_s.iter().zip(expected) {
            assert!(close(*got, want), "got {got}, want {want}");
        }
        assert!(
            close(chart.main_bpm, 60.0),
            "60 BPM covers 4 of the 5.5 s, got {}",
            chart.main_bpm
        );
        assert_eq!(chart.tempo_count, 3);
    }

    #[test]
    fn finds_the_backing_track_and_its_start_time() {
        let chart =
            parse("#BPM: 120\n#WAV01: snare.wav\n#WAVZZ: bgm.ogg\n#00101: 00ZZ\n#00012: 01\n");
        assert_eq!(chart.bgm.len(), 1);
        assert!(close(chart.bgm[0].0, 3.0));
        assert_eq!(chart.bgm[0].1, "bgm.ogg");
    }

    #[test]
    fn chart_without_drums_is_empty_not_an_error() {
        let chart = parse("#TITLE: nothing\n#BPM: 150\n");
        assert!(chart.drum_times_s.is_empty());
        assert_eq!(chart.tempo_count, 0);
    }
}
