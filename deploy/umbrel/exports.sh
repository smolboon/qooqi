# MIT License — Copyright (c) Qooqi Contributors
# UmbrelOS environment exports for the Qooqi app.
# Sourced by UmbrelOS during app lifecycle; contains only non-secret defaults.

export APP_QOOQI_PORT="${APP_QOOQI_PORT:-3773}"
export APP_QOOQI_HOST="${APP_QOOQI_HOST:-qooqi_server_1}"
export APP_QOOQI_INTERNAL_URL="http://${APP_QOOQI_HOST}:${APP_QOOQI_PORT}"
export APP_QOOQI_HEALTH_URL="${APP_QOOQI_INTERNAL_URL}/health"
