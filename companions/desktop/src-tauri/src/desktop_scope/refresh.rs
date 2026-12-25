//! Share only overlapping requests for the same refresh. Never cache a lookup
//! after completion or combine enrollment, user edits, scans, or post-write
//! verification with a request which might predate that change.
use super::*;
use std::collections::HashMap;
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::Instant;

#[derive(PartialEq, Eq, Hash, Clone, Copy)]
pub(super) enum Kind {
    Sync,
    Initial,
}
#[derive(PartialEq, Eq, Hash, Clone)]
struct Key(PathBuf, String, u64, Kind);
enum Reply {
    Success(Value),
    Failure(String, Option<i64>),
}
#[derive(Default)]
struct Work {
    reply: Mutex<Option<Reply>>,
    done: Condvar,
}
static CURRENT: LazyLock<Mutex<HashMap<Key, Arc<Work>>>> = LazyLock::new(Default::default);
struct Leader(Key, Arc<Work>);
impl Drop for Leader {
    fn drop(&mut self) {
        CURRENT.lock().unwrap().remove(&self.0);
        let mut reply = self.1.reply.lock().unwrap();
        if reply.is_none() {
            *reply = Some(Reply::Failure(
                "Refresh was interrupted. Try again.".into(),
                None,
            ));
        }
        self.1.done.notify_all();
    }
}

pub(super) fn share(
    home: &Path,
    generation: &str,
    kind: Kind,
    op: impl FnOnce() -> Result<Value>,
) -> Result<Value> {
    let key = Key(
        home.to_path_buf(),
        generation.into(),
        update_barrier::generation(),
        kind,
    );
    let prior = {
        let mut jobs = CURRENT.lock().unwrap();
        if let Some(work) = jobs.get(&key) {
            Ok(work.clone())
        } else {
            let work = Arc::new(Work::default());
            jobs.insert(key.clone(), work.clone());
            Err(Leader(key, work))
        }
    };
    match prior {
        Err(leader) => {
            let result = op();
            *leader.1.reply.lock().unwrap() = Some(match &result {
                Ok(data) => Reply::Success(data.clone()),
                Err(e) => Reply::Failure(
                    e.to_string(),
                    e.downcast_ref::<requests::RetryLater>().map(|v| v.0),
                ),
            });
            drop(leader);
            result
        }
        Ok(work) => {
            let started = Instant::now();
            let mut state = work.reply.lock().unwrap();
            loop {
                update_barrier::checkpoint()?;
                match state.as_ref() {
                    Some(Reply::Success(v)) => return Ok(v.clone()),
                    Some(Reply::Failure(_, Some(delay))) => {
                        return Err(requests::RetryLater(*delay).into())
                    }
                    Some(Reply::Failure(text, None)) => return Err(anyhow::anyhow!("{text}")),
                    None => {}
                }
                ensure!(
                    started.elapsed() < Duration::from_secs(60),
                    "Your first refresh is still running. Check its progress before retrying."
                );
                state = work
                    .done
                    .wait_timeout(state, Duration::from_millis(100))
                    .unwrap()
                    .0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlaps_share_a_refresh_but_do_not_cache_or_cross_accounts() -> Result<()> {
        use std::sync::mpsc::channel;
        use std::thread;
        let temp = tempfile::tempdir()?;
        let home = temp.path();
        let (begin, ready) = channel();
        let (complete, wait) = channel();
        thread::scope(|s| -> Result<()> {
            let first = s.spawn(move || {
                share(home, "one", Kind::Sync, || {
                    begin.send(())?;
                    wait.recv_timeout(Duration::from_secs(5))?;
                    Ok(json!({"changedMedia":["1"]}))
                })
            });
            ready.recv_timeout(Duration::from_secs(5))?;
            let second =
                s.spawn(move || share(home, "one", Kind::Sync, || anyhow::bail!("duplicate")));
            let start = Instant::now();
            while !CURRENT
                .lock()
                .unwrap()
                .iter()
                .any(|(k, v)| k.0 == home && Arc::strong_count(v) >= 3)
            {
                ensure!(
                    start.elapsed() < Duration::from_secs(4),
                    "Refresh not shared"
                );
                thread::yield_now();
            }
            assert_eq!(share(home, "two", Kind::Sync, || Ok(json!(2)))?, 2);
            assert_eq!(share(home, "one", Kind::Initial, || Ok(json!(3)))?, 3);
            complete.send(())?;
            assert_eq!(first.join().unwrap()?, second.join().unwrap()?);
            assert_eq!(share(home, "one", Kind::Sync, || Ok(json!(4)))?, 4);
            Ok(())
        })
    }
}
