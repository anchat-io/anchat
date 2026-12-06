//! Bulk work off the caller's thread.
//!
//! Single primitives are microseconds and stay synchronous (a JSI call returns
//! at once). A prekey batch or Argon2id is not: run on the caller's thread it
//! is exactly the freeze this worker exists to remove. `run_blocking` hands the
//! closure to its own OS thread and gives back a future the foreign runtime
//! polls, so the JS thread only ever waits on a promise.
//!
//! A thread per call, not a pool: these calls are rare (a signup, a pool
//! top-up, a recovery) and a pool would be a place for secrets to linger.

use futures_channel::oneshot;

use crate::error::CoreError;

pub(crate) async fn run_blocking<T, F>(work: F) -> Result<T, CoreError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, CoreError> + Send + 'static,
{
    let (tx, rx) = oneshot::channel();
    std::thread::Builder::new()
        .name("anchat-crypto-core".into())
        .spawn(move || {
            // A receiver that is gone (the promise was dropped) is not an error
            // worth reporting: nobody is waiting for the answer.
            let _ = tx.send(work());
        })
        .map_err(|e| CoreError::Internal {
            reason: format!("could not start a worker thread: {e}"),
        })?;
    match rx.await {
        Ok(result) => result,
        // The sender dropped without sending: the worker panicked.
        Err(_) => Err(CoreError::Internal {
            reason: "the worker thread panicked".into(),
        }),
    }
}
