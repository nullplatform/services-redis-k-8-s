{
  "name": "Restart Instance",
  "slug": "restart-instance",
  "type": "custom",
  "annotations": {},
  "retryable": true,
  "parameters": {
    "schema": {
      "type": "object",
      "required": [],
      "properties": {}
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [],
      "properties": {
        "status": {
          "type": "string",
          "title": "Status",
          "description": "Result of the rollout restart of the Redis Deployment"
        }
      }
    },
    "values": {}
  }
}
