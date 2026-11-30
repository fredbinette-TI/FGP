terraform {
  required_version = ">= 1.5.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
    # google-beta is required for google_project_service_identity, used to
    # force-create the Pub/Sub service agent before IAM bindings reference it.
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "~> 5.0"
    }
  }

  # Remote state backend is intentionally left to the operator.
  # Configure a GCS backend at init time, e.g.:
  #   terraform init -backend-config=backend.hcl
  # See warehouse/README.md for details.
  backend "gcs" {}
}
