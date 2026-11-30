terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }

  # Remote state in S3 (native S3 locking). Configure at init time:
  #   terraform init -backend-config="bucket=<state-bucket>" \
  #     -backend-config="key=fgp/aws.tfstate" -backend-config="region=<region>"
  backend "s3" {
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      project    = "fgp"
      managed_by = "terraform"
    }
  }
}
