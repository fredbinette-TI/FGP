provider "google" {
  project = var.project_id
  region  = var.region

  # Authentication is provided via Application Default Credentials (ADC)
  # or Workload Identity in CI. No service-account keys live in this repo.
}

# google-beta is used only for google_project_service_identity (Pub/Sub service
# agent). It shares the same ADC/Workload Identity credentials as the google
# provider above.
provider "google-beta" {
  project = var.project_id
  region  = var.region
}
