# The cheapest shape that still shows every part running: one of each, no standby, and easy to remove.
# About $84 a month in us-east-1 if it runs all the time (docs/AWS.md). Tear it down after a demo.
environment       = "portfolio"
high_availability = false
private_tasks     = false
protect_data      = false

api    = { cpu = 256, memory = 512, min = 1, max = 2 }
worker = { cpu = 512, memory = 1024, min = 1, max = 2, concurrency = 2 }

database = {
  instance_class  = "db.t4g.micro"
  storage_gb      = 20
  max_storage_gb  = 40
  backup_days     = 1
  max_connections = 80
}
redis_node_type    = "cache.t4g.micro"
log_retention_days = 7
monthly_budget_usd = 100

github = { repository = "sivamacharla/conversation-intelligence-engine", environment = "portfolio", create_provider = true }

# Still needed: alert_email, image_tag. Give them on the command line; an address does not belong in a public file.
