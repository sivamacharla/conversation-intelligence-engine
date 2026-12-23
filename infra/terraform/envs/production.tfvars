# Two of everything in two zones, containers without public addresses, a firewall, and data that cannot
# be deleted by mistake. About $425 a month before traffic and models (docs/AWS.md).
environment       = "production"
high_availability = true
private_tasks     = true
protect_data      = true
web_firewall      = true

api         = { cpu = 512, memory = 1024, min = 2, max = 6 }
worker      = { cpu = 1024, memory = 2048, min = 2, max = 8, concurrency = 4 }
transcriber = { cpu = 512, memory = 1024, count = 1 }

database = {
  instance_class  = "db.t4g.medium"
  storage_gb      = 100
  max_storage_gb  = 500
  backup_days     = 14
  max_connections = 400
}
redis_node_type    = "cache.t4g.small"
log_retention_days = 90
monthly_budget_usd = 600

github = { repository = "sivamacharla/conversation-intelligence-engine", environment = "production", create_provider = true }

# Still needed: alert_email, image_tag, and domain = { name, zone_id }.
