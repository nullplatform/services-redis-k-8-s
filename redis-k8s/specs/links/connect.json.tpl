{
  "name": "Connect",
  "slug": "connect",
  "unique": true,
  "assignable_to": "any",
  "use_default_actions": true,
  "selectors": {
    "category": "Database",
    "imported": false,
    "provider": "Kubernetes",
    "sub_category": "Cache"
  },
  "attributes": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [],
      "properties": {
        "redis_host": {
          "type": "string",
          "title": "REDIS_HOST",
          "description": "In-cluster DNS name of the Redis instance (exported as env var)",
          "export": true,
          "visibleOn": ["read"],
          "editableOn": [],
          "order": 1
        },
        "redis_port": {
          "type": "string",
          "title": "REDIS_PORT",
          "description": "Redis port (exported as env var)",
          "export": true,
          "visibleOn": ["read"],
          "editableOn": [],
          "order": 2
        },
        "redis_auth": {
          "type": "string",
          "title": "REDIS_AUTH",
          "description": "Redis password, only when the service requires one (delivered as a secret env var)",
          "export": {"type": "environment_variable", "secret": true},
          "secret": true,
          "visibleOn": [],
          "editableOn": [],
          "order": 3
        }
      }
    },
    "values": {}
  }
}
