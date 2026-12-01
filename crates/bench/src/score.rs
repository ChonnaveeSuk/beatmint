//! Event matching for precision / recall / F1.

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Match {
    pub reference: usize,
    pub detected: usize,
    pub matched: usize,
}

impl Match {
    pub fn precision(&self) -> f64 {
        if self.detected == 0 {
            0.0
        } else {
            self.matched as f64 / self.detected as f64
        }
    }

    pub fn recall(&self) -> f64 {
        if self.reference == 0 {
            0.0
        } else {
            self.matched as f64 / self.reference as f64
        }
    }

    pub fn f1(&self) -> f64 {
        let (p, r) = (self.precision(), self.recall());
        if p + r == 0.0 {
            0.0
        } else {
            2.0 * p * r / (p + r)
        }
    }

    pub fn add(&mut self, other: &Match) {
        self.reference += other.reference;
        self.detected += other.detected;
        self.matched += other.matched;
    }
}

/// Pairs each reference event with at most one detection within `tolerance_ms`.
/// Both lists must be sorted ascending.
pub fn match_events(reference: &[f64], detected: &[f64], tolerance_ms: f64) -> Match {
    let (mut r, mut d, mut matched) = (0, 0, 0);
    while r < reference.len() && d < detected.len() {
        let gap = detected[d] - reference[r];
        if gap.abs() <= tolerance_ms {
            matched += 1;
            r += 1;
            d += 1;
        } else if gap < 0.0 {
            d += 1;
        } else {
            r += 1;
        }
    }
    Match {
        reference: reference.len(),
        detected: detected.len(),
        matched,
    }
}

/// Collapses events closer than `window_ms` to the first of each group. Input must be sorted.
pub fn merge_close(times: &[f64], window_ms: f64) -> Vec<f64> {
    let mut out: Vec<f64> = Vec::new();
    for &t in times {
        if out.last().is_none_or(|last| t - last >= window_ms) {
            out.push(t);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn perfect_detection_scores_one() {
        let m = match_events(&[100.0, 600.0, 1100.0], &[110.0, 590.0, 1100.0], 50.0);
        assert_eq!(m.matched, 3);
        assert_eq!((m.precision(), m.recall(), m.f1()), (1.0, 1.0, 1.0));
    }

    #[test]
    fn extras_cost_precision_and_misses_cost_recall() {
        // 4 drum hits; 2 found, 1 missed by 51 ms (which also counts as an extra), 1 not found, 1 unrelated extra.
        let m = match_events(
            &[100.0, 600.0, 1100.0, 1600.0],
            &[100.0, 350.0, 650.0, 1151.0],
            50.0,
        );
        assert_eq!(
            m,
            Match {
                reference: 4,
                detected: 4,
                matched: 2
            }
        );
        assert_eq!((m.precision(), m.recall(), m.f1()), (0.5, 0.5, 0.5));
    }

    #[test]
    fn one_detection_cannot_match_two_hits() {
        let m = match_events(&[100.0, 140.0], &[120.0], 50.0);
        assert_eq!(m.matched, 1);
        assert_eq!(m.recall(), 0.5);
    }

    #[test]
    fn tolerance_boundary_is_inclusive() {
        assert_eq!(match_events(&[1000.0], &[1050.0], 50.0).matched, 1);
        assert_eq!(match_events(&[1000.0], &[949.0], 50.0).matched, 0);
    }

    #[test]
    fn empty_sides_score_zero_without_dividing_by_zero() {
        let none = match_events(&[], &[], 50.0);
        assert_eq!(
            (none.precision(), none.recall(), none.f1()),
            (0.0, 0.0, 0.0)
        );
        assert_eq!(match_events(&[100.0], &[], 50.0).f1(), 0.0);
    }

    #[test]
    fn merge_close_keeps_one_event_per_cluster() {
        assert_eq!(
            merge_close(&[0.0, 0.0, 10.0, 29.0, 31.0, 500.0], 30.0),
            vec![0.0, 31.0, 500.0]
        );
    }
}
