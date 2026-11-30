# ---------------------------------------------------------------------------
# Project API (service) enablement (FGP-1)
#
# Makes the IaC foundation self-bootstrapping: on a fresh project a bare
# `terraform apply` used to fail until an operator manually ran
# `gcloud services enable ...` for bigquery/pubsub/run/compute/secretmanager.
# These resources enable the required APIs first, and every downstream resource
# `depends_on` the whole collection so APIs are on before it is created.
#
# Toggle with var.enable_services (default true). Orgs that manage API
# enablement centrally (e.g. via an org policy or a landing-zone module) set it
# false to yield an empty set — the `depends_on = [google_project_service.apis]`
# references stay valid against the empty map, so nothing else changes.
#
# `google_project_service` makes no provider API calls at `validate` time, so
# offline `fmt`/`init -backend=false`/`validate` stay green without credentials.
# ---------------------------------------------------------------------------

locals {
  # Empty set disables management entirely (references to the whole resource
  # collection remain valid — see the depends_on notes on downstream resources).
  services = var.enable_services ? toset(var.activate_apis) : toset([])
}

resource "google_project_service" "apis" {
  for_each = local.services

  project = var.project_id
  service = each.value

  # A shared warehouse project must NEVER turn off an API on `terraform
  # destroy` — other workloads may depend on it. Keep both disable_* false.
  disable_on_destroy         = false
  disable_dependent_services = false
}
