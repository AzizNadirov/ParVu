//! Pacing for rate-limited providers: requests to one provider start at
//! least `60 / requests_per_minute` seconds apart, measured from the start
//! of the previous request, across questions and windows of the app.
//!
//! A request first books its start time ([`Pacer::book`]): the earliest
//! slot after the last booked one. The caller waits until then and commits
//! the booking when the request goes out. A booking dropped without being
//! committed (the user pressed Stop during the wait) gives its slot back if
//! no later booking followed it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Where the pacer reads the time (tests use a fake one).
pub trait Clock: Send + Sync {
    fn now(&self) -> Instant;
}

/// The real clock.
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
}

/// A clock that only moves when told to (tests).
pub struct FakeClock(Mutex<Instant>);

impl FakeClock {
    pub fn new() -> Arc<Self> {
        Arc::new(FakeClock(Mutex::new(Instant::now())))
    }
    pub fn advance(&self, d: Duration) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) += d;
    }
}

impl Clock for FakeClock {
    fn now(&self) -> Instant {
        *self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Keeps one provider's requests at least `interval` apart.
pub struct Pacer {
    interval: Duration,
    clock: Arc<dyn Clock>,
    /// Start of the latest booked request.
    last: Mutex<Option<Instant>>,
}

impl Pacer {
    /// A pacer for `requests_per_minute` (at least 1).
    pub fn per_minute(requests_per_minute: u32) -> Arc<Self> {
        Self::with_clock(interval_for(requests_per_minute), Arc::new(SystemClock))
    }

    pub fn with_clock(interval: Duration, clock: Arc<dyn Clock>) -> Arc<Self> {
        Arc::new(Pacer { interval, clock, last: Mutex::new(None) })
    }

    pub fn interval(&self) -> Duration {
        self.interval
    }

    /// Book the next request's start: now, or `interval` after the latest
    /// booked start, whichever is later.
    pub fn book(self: &Arc<Self>) -> Booking {
        let now = self.clock.now();
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        let at = match *last {
            Some(prev) => (prev + self.interval).max(now),
            None => now,
        };
        let prev = last.replace(at);
        Booking { pacer: self.clone(), at, prev, wait: at - now, committed: false }
    }
}

/// The time between requests for `requests_per_minute`.
pub fn interval_for(requests_per_minute: u32) -> Duration {
    Duration::from_secs_f64(60.0 / f64::from(requests_per_minute.max(1)))
}

/// A booked request start; see [`Pacer::book`].
pub struct Booking {
    pacer: Arc<Pacer>,
    at: Instant,
    prev: Option<Instant>,
    wait: Duration,
    committed: bool,
}

impl Booking {
    /// How long to wait, from the moment of booking, before sending.
    pub fn wait(&self) -> Duration {
        self.wait
    }

    /// The request went out: the slot is used.
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for Booking {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let mut last = self.pacer.last.lock().unwrap_or_else(|e| e.into_inner());
        if *last == Some(self.at) {
            *last = self.prev;
        }
    }
}

/// The app-wide pacer of provider `id` (one per provider, shared by every
/// question and window). A changed rate replaces it.
pub fn pacer_for(id: &str, requests_per_minute: u32) -> Arc<Pacer> {
    static PACERS: OnceLock<Mutex<HashMap<String, Arc<Pacer>>>> = OnceLock::new();
    let mut all = PACERS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let interval = interval_for(requests_per_minute);
    match all.get(id) {
        Some(p) if p.interval == interval => p.clone(),
        _ => {
            let p = Pacer::per_minute(requests_per_minute);
            all.insert(id.to_string(), p.clone());
            p
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: Duration = Duration::from_secs(1);

    #[test]
    fn requests_start_an_interval_apart() {
        let clock = FakeClock::new();
        let p = Pacer::with_clock(30 * S, clock.clone());
        let a = p.book();
        assert_eq!(a.wait(), Duration::ZERO, "the first request goes at once");
        a.commit();
        clock.advance(10 * S);
        let b = p.book();
        assert_eq!(b.wait(), 20 * S, "30 s after the previous start");
        b.commit();
        // Booked while b still waits: after b's slot.
        let c = p.book();
        assert_eq!(c.wait(), 50 * S);
        c.commit();
        clock.advance(200 * S);
        assert_eq!(p.book().wait(), Duration::ZERO, "a long pause needs no wait");
    }

    #[test]
    fn a_cancelled_booking_gives_its_slot_back() {
        let clock = FakeClock::new();
        let p = Pacer::with_clock(30 * S, clock.clone());
        p.book().commit();
        clock.advance(5 * S);
        let b = p.book();
        assert_eq!(b.wait(), 25 * S);
        drop(b); // Stop during the wait
        clock.advance(5 * S);
        assert_eq!(p.book().wait(), 20 * S, "measured from the last request that went out");
    }

    #[test]
    fn a_cancelled_booking_with_a_later_one_keeps_the_order() {
        let clock = FakeClock::new();
        let p = Pacer::with_clock(10 * S, clock.clone());
        p.book().commit();
        let b = p.book();
        let c = p.book();
        assert_eq!((b.wait(), c.wait()), (10 * S, 20 * S));
        drop(b);
        c.commit();
        assert_eq!(p.book().wait(), 30 * S, "c's slot stays booked");
    }

    #[test]
    fn pacers_are_per_provider() {
        let a = pacer_for("pace-test-a", 2);
        let b = pacer_for("pace-test-b", 2);
        a.book().commit();
        assert_eq!(b.book().wait(), Duration::ZERO, "another provider isn't held up");
        assert!(a.book().wait() > 29 * S);
        assert!(Arc::ptr_eq(&a, &pacer_for("pace-test-a", 2)), "shared across questions");
        assert_eq!(pacer_for("pace-test-a", 6).interval(), 10 * S, "a new rate replaces it");
        assert_eq!(interval_for(0), 60 * S);
    }
}
