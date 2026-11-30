# ---------------------------------------------------------------------------
# Identity-Aware Proxy (IAP) for the dashboard front door (FGP-32 / E12)
#
# IAP is enabled on the shared LB BACKEND SERVICES (dashboard.tf), not directly
# on Cloud Run, to stay consistent with the repo's LB pattern. One Google
# sign-in then gates BOTH the SPA and the API. Three moving parts:
#   1. an OAuth client — either created here (google_iap_brand + google_iap_client,
#      gated on iap_create_brand) OR passed in (var.iap_oauth_client_id/secret);
#   2. the IAP service agent granted roles/run.invoker on BOTH Cloud Run services
#      so IAP can invoke the origins (and allUsers is NOT granted — see
#      dashboard.tf — so the front door fails CLOSED);
#   3. human access via roles/iap.httpsResourceAccessor to var.iap_members on
#      both backend services.
#
# All gated on local.iap_enabled (enable_iap AND enable_dashboard — IAP only
# means something with the shared LB). IAP requires HTTPS, so enable_iap
# requires dashboard_domain (validated in variables.tf).
#
# WARNING (risk #1): google_iap_brand creates only an ORG-INTERNAL consent
# screen and a brand is a project SINGLETON — if the project already has one, a
# create conflicts. Leave iap_create_brand=false and pass an existing client
# id/secret in that case. External brands cannot be created via API at all.
# ---------------------------------------------------------------------------

locals {
  # IAP only attaches to the shared LB backends, so it needs the dashboard on.
  # Gating on both keeps the IAP resources' [0] cross-references valid and makes
  # a stray enable_iap-without-enable_dashboard a no-op rather than an apply error
  # (the check block below surfaces it, and it fails closed — no public access).
  iap_enabled = var.enable_iap && var.enable_dashboard

  # OAuth client fed into the backend services' iap{} block: the created client
  # when iap_create_brand, else the operator-supplied existing client.
  iap_oauth_client_id     = local.iap_enabled ? (var.iap_create_brand ? one(google_iap_client.dashboard[*].client_id) : var.iap_oauth_client_id) : ""
  iap_oauth_client_secret = local.iap_enabled ? (var.iap_create_brand ? one(google_iap_client.dashboard[*].secret) : var.iap_oauth_client_secret) : ""

  # Member string for the IAP service agent (empty when IAP is off).
  iap_sa_member = local.iap_enabled ? "serviceAccount:${one(google_project_service_identity.iap[*].email)}" : ""
}

# Surface a loud warning (rather than a silent no-op) if IAP is requested without
# the dashboard LB it must attach to. `check` is supported since Terraform 1.5.
check "iap_requires_dashboard" {
  assert {
    condition     = !var.enable_iap || var.enable_dashboard
    error_message = "enable_iap has no effect without enable_dashboard — IAP attaches to the shared dashboard LB backend services. Enable the dashboard too."
  }
}

# Force-create the IAP service agent so the run.invoker bindings below don't race
# a not-yet-created agent on a fresh project, and expose its email directly (no
# project-number lookup). Requires the google-beta provider (as with pubsub/DTS).
resource "google_project_service_identity" "iap" {
  count = local.iap_enabled ? 1 : 0

  provider = google-beta
  project  = var.project_id
  service  = "iap.googleapis.com"

  depends_on = [google_project_service.apis]
}

# Optional OAuth consent brand (ORG-INTERNAL only). A project singleton — see the
# header WARNING. Only created when iap_create_brand is set.
resource "google_iap_brand" "dashboard" {
  count = local.iap_enabled && var.iap_create_brand ? 1 : 0

  project           = var.project_id
  support_email     = var.iap_support_email
  application_title = "FGP Dashboard"

  depends_on = [google_project_service.apis]
}

# Optional OAuth client under the brand above. Its client_id/secret feed the
# backend services' iap{} block via the locals at the top of this file.
resource "google_iap_client" "dashboard" {
  count = local.iap_enabled && var.iap_create_brand ? 1 : 0

  display_name = "FGP Dashboard IAP client"
  brand        = google_iap_brand.dashboard[0].name
}

# IAP invokes the Cloud Run origins as the IAP service agent, so it needs
# run.invoker on BOTH services. Granting invoker ONLY to the IAP SA (never
# allUsers when IAP is on) is what makes the front door fail closed.
resource "google_cloud_run_v2_service_iam_member" "iap_invoker_dashboard" {
  count = local.iap_enabled ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.dashboard[0].name
  role     = "roles/run.invoker"
  member   = local.iap_sa_member
}

resource "google_cloud_run_v2_service_iam_member" "iap_invoker_dashboard_api" {
  count = local.iap_enabled ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.dashboard_api[0].name
  role     = "roles/run.invoker"
  member   = local.iap_sa_member
}

# Human access THROUGH IAP: grant roles/iap.httpsResourceAccessor to each
# iap_member on both backend services. Empty iap_members => no one gets in (set
# it so operators can actually reach the front door).
resource "google_iap_web_backend_service_iam_member" "dashboard_accessors" {
  for_each = local.iap_enabled ? toset(var.iap_members) : toset([])

  project             = var.project_id
  web_backend_service = google_compute_backend_service.dashboard[0].name
  role                = "roles/iap.httpsResourceAccessor"
  member              = each.value
}

resource "google_iap_web_backend_service_iam_member" "dashboard_api_accessors" {
  for_each = local.iap_enabled ? toset(var.iap_members) : toset([])

  project             = var.project_id
  web_backend_service = google_compute_backend_service.dashboard_api[0].name
  role                = "roles/iap.httpsResourceAccessor"
  member              = each.value
}
