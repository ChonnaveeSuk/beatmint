//! Synthesised audio with known tempo, shared by the integration tests.
#![allow(dead_code)]

pub const SR: u32 = 44_100;

/// Small deterministic noise source so the fixtures are identical on every run.
pub struct Noise(pub u32);

impl Noise {
    pub fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.0 >> 8) as f32 / (1 << 23) as f32 - 1.0
    }
}

pub fn add_burst(
    pcm: &mut [f32],
    sr: u32,
    at_s: f64,
    len_s: f64,
    mut sample: impl FnMut(f64) -> f32,
) {
    let start = (at_s * f64::from(sr)).round() as usize;
    let len = (len_s * f64::from(sr)) as usize;
    for i in 0..len {
        if let Some(slot) = pcm.get_mut(start + i) {
            *slot += sample(i as f64 / f64::from(sr));
        }
    }
}

pub fn kick(pcm: &mut [f32], sr: u32, at_s: f64) {
    add_burst(pcm, sr, at_s, 0.15, |t| {
        let freq = 50.0 + 90.0 * (-t * 30.0).exp();
        (0.9 * (std::f64::consts::TAU * freq * t).sin() * (-t * 22.0).exp()) as f32
    });
}

pub fn snare(pcm: &mut [f32], sr: u32, at_s: f64, noise: &mut Noise) {
    add_burst(pcm, sr, at_s, 0.12, |t| {
        let body = (std::f64::consts::TAU * 190.0 * t).sin() * 0.3;
        ((body + f64::from(noise.next()) * 0.4) * (-t * 28.0).exp()) as f32
    });
}

pub fn hat(pcm: &mut [f32], sr: u32, at_s: f64, noise: &mut Noise) {
    let mut prev = 0.0;
    add_burst(pcm, sr, at_s, 0.03, |t| {
        let n = noise.next();
        let high = n - prev; // first difference = crude high-pass
        prev = n;
        high * 0.2 * (-t * 120.0).exp() as f32
    });
}

/// One percussive click per beat, first beat at `first_s`.
pub fn click_track(bpm: f64, first_s: f64, seconds: f64, sr: u32) -> (Vec<f32>, Vec<f64>) {
    let mut pcm = vec![0f32; (seconds * f64::from(sr)) as usize];
    let mut noise = Noise(7);
    let mut times = Vec::new();
    let mut t = first_s;
    while t < seconds - 0.2 {
        snare(&mut pcm, sr, t, &mut noise);
        times.push(t * 1000.0);
        t += 60.0 / bpm;
    }
    (pcm, times)
}

/// Kick on every beat, snare on beats 2 and 4, hats on 8ths, 16th hats in every 4th bar,
/// over a quiet sustained pad.
pub fn drum_loop(bpm: f64, seconds: f64, sr: u32) -> Vec<f32> {
    let n = (seconds * f64::from(sr)) as usize;
    let mut pcm: Vec<f32> = (0..n)
        .map(|i| (0.05 * (std::f64::consts::TAU * 220.0 * i as f64 / f64::from(sr)).sin()) as f32)
        .collect();
    let mut noise = Noise(42);
    let beat = 60.0 / bpm;
    let mut sixteenth = 0u32;
    loop {
        let t = 0.5 + f64::from(sixteenth) * beat / 4.0;
        if t > seconds - 0.3 {
            break;
        }
        let in_beat = sixteenth % 4;
        let beat_no = sixteenth / 4;
        let busy_bar = (beat_no / 4) % 4 == 3;
        if in_beat == 0 {
            kick(&mut pcm, sr, t);
            if beat_no % 2 == 1 {
                snare(&mut pcm, sr, t, &mut noise);
            }
        }
        if in_beat.is_multiple_of(2) || busy_bar {
            hat(&mut pcm, sr, t, &mut noise);
        }
        sixteenth += 1;
    }
    pcm
}
