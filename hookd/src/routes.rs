// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! HTTP route table for `fleet-hookd`.

use axum::routing::{get, post};
use axum::Router;

use crate::handlers::{health_handler, state_handler, webhook_handler};
use crate::state::AppState;

pub fn create_router(state: AppState) -> Router {
    Router::new()
        .route("/webhook", post(webhook_handler))
        .route("/github/hooks", post(webhook_handler))
        .route("/health", get(health_handler))
        .route("/state", get(state_handler))
        .with_state(state)
}
