# ---------------------------------------------------------------------------
# Secret Manager: hashing pepper for the pixel gateway (FGP-7)
#
# The gateway keyed-hashes IP / identifiers with a secret "pepper" before it
# publishes events, so raw identifiers never reach the warehouse. This file
# provisions the secret *container* only — the value is NEVER committed.
#
# The operator supplies the value one of two ways:
#   1. sensitive TF_VAR_pepper_value (creates a version below), or
#   2. out-of-band (`gcloud secrets versions add` / console) — leave the var null.
#
# Gated on var.enable_gateway via `count` so nothing is created when the
# gateway is disabled.
# ---------------------------------------------------------------------------

resource "google_secret_manager_secret" "pepper" {
  count = var.enable_gateway ? 1 : 0

  project   = var.project_id
  secret_id = var.pepper_secret_id
  labels    = local.common_labels

  replication {
    auto {}
  }

  # Enable the Secret Manager API before creating the secret container.
  # Whole-resource depends_on stays valid when enable_services is empty.
  depends_on = [google_project_service.apis]
}

# Optional first version — only when the operator opts in via TF_VAR_pepper_value.
# Otherwise the value is added out-of-band and never touches the repo or state.
resource "google_secret_manager_secret_version" "pepper" {
  count = var.enable_gateway && var.pepper_value != null ? 1 : 0

  secret      = google_secret_manager_secret.pepper[0].id
  secret_data = var.pepper_value
}
