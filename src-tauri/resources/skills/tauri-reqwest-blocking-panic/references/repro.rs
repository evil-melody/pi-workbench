// Minimal reproduction of the Tauri/tokio "Cannot drop a runtime" panic.
// Verified on tokio 1.52.3 + reqwest 0.12.28.
//
// Run:
//   cargo new --bin rt_repro && cd rt_repro
//   # add to Cargo.toml: tokio = { version = "1.52.3", features = ["full"] }
//   #                 reqwest = { version = "0.12.28", default-features = false, features = ["rustls-tls","blocking"] }
//   cargo run
//
// Expected output:
//   BAD pattern result: false   <- dropping blocking client on an async worker PANICS
//   GOOD pattern result: true   <- spawn_blocking is safe
//   DONE

use std::time::Duration;

async fn drop_blocking_on_async_worker() {
    // BAD: create + drop reqwest::blocking::Client on an async worker (entered runtime)
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let _ = client.get("https://example.com").send();
    drop(client); // internal runtime dropped on entered worker -> panic
}

async fn drop_blocking_in_spawn_blocking() {
    // GOOD: create + use + drop inside spawn_blocking (blocking pool thread)
    let _ = tokio::task::spawn_blocking(|| {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let _ = client.get("https://example.com").send();
        drop(client);
    })
    .await;
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let r1 = tokio::spawn(async {
        drop_blocking_on_async_worker().await;
    })
    .await;
    println!("BAD pattern result: {:?}", r1.is_ok());

    let r2 = tokio::spawn(async {
        drop_blocking_in_spawn_blocking().await;
    })
    .await;
    println!("GOOD pattern result: {:?}", r2.is_ok());

    println!("DONE");
}
