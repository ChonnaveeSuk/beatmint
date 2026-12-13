//! The one gate every request to ElevenLabs goes through, in the server and in `beatmint-ai`.
//!
//! The account allows only a few requests at the same time (3 on the Starter plan); one more
//! is answered 429 `concurrent_limit_exceeded`. The gate lets `ELEVENLABS_MAX_CONCURRENCY`
//! (default 3) run and makes the rest wait. When there is a queue, the host goes first: a
//! level made from the host screen is what the whole room is waiting for. Then the levels
//! players make themselves, then the announcer's line about one player's result. Such a line
//! is only worth hearing right after the run, so it waits three seconds at most and is then
//! dropped instead of being spoken late, over the next thing in the game. Last of all come
//! the voices of a boss's later forms (Boss Rush), which nobody hears before the level's
//! first round is over: they wait for as long as it takes.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

/// How many requests run at the same time when `ELEVENLABS_MAX_CONCURRENCY` is not set.
pub const DEFAULT_MAX: usize = 3;
/// How long the announcer's line waits for a free place before it is dropped.
pub const COMMENTARY_PATIENCE: Duration = Duration::from_secs(3);
/// The wait before the first new try after a 429 `concurrent_limit_exceeded`. It doubles
/// each time: 400 ms, 800 ms, 1600 ms, and then the request has failed.
pub const FIRST_RETRY: Duration = Duration::from_millis(400);
pub const RETRIES: u32 = 3;

/// Who is asking. `Host` (the music and the boss's voice of a level made from the host
/// screen) is let in before `Show` (the same for a level a player makes), both before
/// `Commentary`, and everything before `Later` (the voices of a boss's later forms).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    Host,
    Show,
    Commentary,
    Later,
}

#[derive(Default)]
struct Line {
    running: usize,
    host: VecDeque<oneshot::Sender<()>>,
    show: VecDeque<oneshot::Sender<()>>,
    commentary: VecDeque<oneshot::Sender<()>>,
    later: VecDeque<oneshot::Sender<()>>,
}

pub struct Gate {
    max: usize,
    patience: Duration,
    first_retry: Duration,
    line: Mutex<Line>,
}

/// A place among the running requests. Dropping it gives the place to whoever is next.
pub struct Permit(Arc<Gate>);

impl Drop for Permit {
    fn drop(&mut self) {
        self.0.leave();
    }
}

/// Someone in the queue. If they stop waiting (they ran out of patience, or their own
/// caller gave up) at the very moment a place is handed to them, the place is given back.
struct Waiting {
    gate: Arc<Gate>,
    place: Option<oneshot::Receiver<()>>,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if let Some(mut place) = self.place.take() {
            place.close();
            if place.try_recv().is_ok() {
                self.gate.leave();
            }
        }
    }
}

impl Gate {
    pub fn new(max: usize) -> Arc<Gate> {
        Gate::with(max, COMMENTARY_PATIENCE, FIRST_RETRY)
    }

    /// With other waits, for tests.
    pub fn with(max: usize, patience: Duration, first_retry: Duration) -> Arc<Gate> {
        Arc::new(Gate {
            max: max.max(1),
            patience,
            first_retry,
            line: Mutex::default(),
        })
    }

    /// `ELEVENLABS_MAX_CONCURRENCY` requests at a time; 3 when it is unset or not a number.
    pub fn from_env() -> Arc<Gate> {
        let max = std::env::var("ELEVENLABS_MAX_CONCURRENCY")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|max| *max >= 1)
            .unwrap_or(DEFAULT_MAX);
        Gate::new(max)
    }

    pub fn max(&self) -> usize {
        self.max
    }

    /// The wait before new try number `attempt` (0, 1, 2) after a concurrency 429.
    pub fn retry_wait(&self, attempt: u32) -> Duration {
        self.first_retry * 2u32.pow(attempt)
    }

    /// Waits for a place. `Commentary` gives up after three seconds in the queue.
    pub async fn enter(self: &Arc<Self>, priority: Priority) -> Result<Permit, String> {
        let place = {
            let mut line = self.line.lock().expect("not poisoned");
            if line.running < self.max {
                line.running += 1;
                return Ok(Permit(self.clone()));
            }
            let (give, place) = oneshot::channel();
            match priority {
                Priority::Host => line.host.push_back(give),
                Priority::Show => line.show.push_back(give),
                Priority::Commentary => line.commentary.push_back(give),
                Priority::Later => line.later.push_back(give),
            }
            place
        };
        let mut waiting = Waiting {
            gate: self.clone(),
            place: Some(place),
        };
        let place = waiting.place.as_mut().expect("just set");
        let given = match priority {
            Priority::Host | Priority::Show | Priority::Later => place.await.is_ok(),
            Priority::Commentary => {
                matches!(tokio::time::timeout(self.patience, place).await, Ok(Ok(())))
            }
        };
        if !given {
            // Dropping `waiting` hands back a place that arrived in the same instant.
            return Err(format!(
                "skipped: no free place within {} s ({} requests at a time)",
                self.patience.as_secs_f32(),
                self.max
            ));
        }
        waiting.place = None;
        Ok(Permit(self.clone()))
    }

    /// A request has ended: its place goes to the next in the queue: the host's, then a
    /// player's level, then commentary, then a later form's voice.
    fn leave(&self) {
        let mut line = self.line.lock().expect("not poisoned");
        loop {
            let next = line
                .host
                .pop_front()
                .or_else(|| line.show.pop_front())
                .or_else(|| line.commentary.pop_front())
                .or_else(|| line.later.pop_front());
            match next {
                // Someone who has stopped waiting cannot take it: try the one after.
                Some(give) => {
                    if give.send(()).is_ok() {
                        return;
                    }
                }
                None => {
                    line.running -= 1;
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const LONG: Duration = Duration::from_secs(30);

    /// Lets the tasks spawned so far run up to their next wait.
    async fn settle() {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn no_more_than_the_limit_are_inside_at_once_and_everyone_gets_in() {
        let gate = Gate::with(3, LONG, FIRST_RETRY);
        let inside = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let mut jobs = Vec::new();
        for _ in 0..10 {
            let (gate, inside, most) = (gate.clone(), inside.clone(), most.clone());
            jobs.push(tokio::spawn(async move {
                let _permit = gate.enter(Priority::Show).await.unwrap();
                let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
                most.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(5)).await;
                inside.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for job in jobs {
            job.await.unwrap();
        }
        assert_eq!(most.load(Ordering::SeqCst), 3);
        assert_eq!(gate.line.lock().unwrap().running, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_show_is_let_in_before_commentary_that_queued_earlier() {
        let gate = Gate::with(1, LONG, FIRST_RETRY);
        let first = gate.enter(Priority::Show).await.unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut jobs = Vec::new();
        for (name, priority) in [
            ("line 1", Priority::Commentary),
            ("line 2", Priority::Commentary),
            ("music", Priority::Show),
            ("boss voice", Priority::Show),
        ] {
            let (gate, order) = (gate.clone(), order.clone());
            jobs.push(tokio::spawn(async move {
                let _permit = gate.enter(priority).await.unwrap();
                order.lock().unwrap().push(name);
            }));
            settle().await;
        }
        drop(first);
        for job in jobs {
            job.await.unwrap();
        }
        assert_eq!(
            *order.lock().unwrap(),
            ["music", "boss voice", "line 1", "line 2"]
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_host_is_let_in_before_players_levels_that_queued_earlier() {
        let gate = Gate::with(1, LONG, FIRST_RETRY);
        let first = gate.enter(Priority::Show).await.unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut jobs = Vec::new();
        for (name, priority) in [
            ("line", Priority::Commentary),
            ("player music 1", Priority::Show),
            ("player music 2", Priority::Show),
            ("host music", Priority::Host),
            ("host boss voice", Priority::Host),
        ] {
            let (gate, order) = (gate.clone(), order.clone());
            jobs.push(tokio::spawn(async move {
                let _permit = gate.enter(priority).await.unwrap();
                order.lock().unwrap().push(name);
            }));
            settle().await;
        }
        drop(first);
        for job in jobs {
            job.await.unwrap();
        }
        assert_eq!(
            *order.lock().unwrap(),
            [
                "host music",
                "host boss voice",
                "player music 1",
                "player music 2",
                "line"
            ]
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_later_forms_voice_waits_behind_everyone_and_is_never_dropped() {
        let gate = Gate::with(1, Duration::from_millis(40), FIRST_RETRY);
        let first = gate.enter(Priority::Show).await.unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut jobs = Vec::new();
        for (name, priority) in [
            ("form 2 voice", Priority::Later),
            ("form 3 voice", Priority::Later),
            ("player music", Priority::Show),
            ("host boss voice", Priority::Host),
        ] {
            let (gate, order) = (gate.clone(), order.clone());
            jobs.push(tokio::spawn(async move {
                let _permit = gate.enter(priority).await.unwrap();
                order.lock().unwrap().push(name);
                tokio::time::sleep(Duration::from_millis(30)).await;
            }));
            settle().await;
        }
        // Longer than commentary would wait: the later voices are still in the queue.
        tokio::time::sleep(Duration::from_millis(80)).await;
        drop(first);
        for job in jobs {
            job.await.unwrap();
        }
        assert_eq!(
            *order.lock().unwrap(),
            [
                "host boss voice",
                "player music",
                "form 2 voice",
                "form 3 voice"
            ]
        );
        assert_eq!(gate.line.lock().unwrap().running, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn commentary_that_waits_too_long_is_dropped_and_the_show_keeps_waiting() {
        let gate = Gate::with(1, Duration::from_millis(40), FIRST_RETRY);
        let busy = gate.enter(Priority::Show).await.unwrap();
        let show = {
            let gate = gate.clone();
            tokio::spawn(async move { gate.enter(Priority::Show).await.map(|_| ()) })
        };
        settle().await;
        let error = gate.enter(Priority::Commentary).await.err().unwrap();
        assert!(error.starts_with("skipped: no free place"), "{error}");
        assert!(!show.is_finished(), "the show has no time limit");
        drop(busy);
        assert_eq!(show.await.unwrap(), Ok(()));
        // The place of the line that gave up was not lost: the gate is empty again.
        assert_eq!(gate.line.lock().unwrap().running, 0);
        assert!(gate.enter(Priority::Commentary).await.is_ok());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_caller_that_gives_up_while_queued_does_not_keep_a_place() {
        let gate = Gate::with(1, LONG, FIRST_RETRY);
        let busy = gate.enter(Priority::Show).await.unwrap();
        let gone = {
            let gate = gate.clone();
            tokio::spawn(async move { gate.enter(Priority::Show).await.map(|_| ()) })
        };
        settle().await;
        gone.abort();
        let _ = gone.await;
        drop(busy);
        assert_eq!(gate.line.lock().unwrap().running, 0);
        assert!(gate.enter(Priority::Show).await.is_ok());
    }

    #[test]
    fn the_waits_between_tries_double() {
        let gate = Gate::new(3);
        let waits: Vec<u128> = (0..RETRIES)
            .map(|n| gate.retry_wait(n).as_millis())
            .collect();
        assert_eq!(waits, [400, 800, 1600]);
        assert_eq!(Gate::new(0).max(), 1);
    }
}
