{
  "name": "Purge Cache",
  "slug": "purge-cache",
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
          "description": "Result of FLUSHALL on this Redis instance"
        }
      }
    },
    "values": {}
  }
}
