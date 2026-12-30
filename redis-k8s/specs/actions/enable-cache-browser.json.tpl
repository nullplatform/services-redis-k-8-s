{
  "name": "Enable Cache Browser",
  "slug": "enable-cache-browser",
  "type": "custom",
  "annotations": {},
  "retryable": true,
  "parameters": {
    "schema": {
      "type": "object",
      "required": [],
      "properties": {},
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Label",
            "text": "Adds the two Redis users the Cache browser connects with. **If this instance does not have them yet, Redis restarts and the cache is emptied.** The applications keep their password and their variables. It needs Redis 7.2 or later: with an older one it stops before changing anything.",
            "options": {
              "format": "markdown"
            }
          }
        ]
      }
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
          "description": "Whether this Redis instance has the Cache browser's users"
        }
      }
    },
    "values": {}
  }
}
