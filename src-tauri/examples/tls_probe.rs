//! Diagnostic utility: checks TLS with the same client configuration as Still.
#[tokio::main(flavor = "current_thread")]
async fn main() {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .unwrap();
    for url in std::env::args().skip(1) {
        match client.get(&url).send().await {
            Ok(response) => println!("{} {}", response.status(), response.url()),
            Err(error) => {
                println!("{}: {:?}", url, error.without_url());
            }
        }
    }
}
